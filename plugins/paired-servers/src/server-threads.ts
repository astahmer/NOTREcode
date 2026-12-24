import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { callerRootedAtOwner } from '@notrecode/kernel/invocation'
import type { WebServer } from '@notrecode/runtime-contracts/servers'
import { StartedBy, type Thread, ThreadsEvent, threadsList, threadsWatch } from '@notrecode/threads/contracts'
import { ThreadCounts, type ThreadFacts, threadsCounts, threadsCountsWatch, threadsFacts, threadsMarkAllRead } from '@notrecode/threads/facts'
import { ThreadPages } from '@notrecode/threads/page-merge'
import { ThreadTally } from '@notrecode/threads/thread-counts'
import { Clock, Context, Duration, Effect, Exit, Option, Schedule, Schema, Stream } from 'effect'
import { encodedOperation } from '@notrecode/transport/client'
import type { ServerLinks } from './server-links.ts'
import type { LastKnown, ServerRowsStore } from './server-rows-store.ts'
import { ServerThreadIds } from './server-thread-ids.ts'

const prefix = ServerThreadIds.prefix

const defaultPageSize = 50

const pageKey = (rows: ReadonlyArray<Thread>) => rows.map(row => `${row.id}@${row.updatedAt}:${row.title}:${row.archivedAt ?? ''}`).join('|')

const decodeList = Schema.decodeUnknownEffect(Schema.toCodecJson(threadsList.output))
const decodeFacts = Schema.decodeUnknownEffect(Schema.toCodecJson(threadsFacts.output))
const decodeCounts = Schema.decodeUnknownOption(Schema.toCodecJson(ThreadCounts))
const decodeMarked = Schema.decodeUnknownOption(Schema.toCodecJson(threadsMarkAllRead.output))
const decodeEvent = Schema.decodeUnknownOption(Schema.toCodecJson(ThreadsEvent))

/** Where a merged watch stands in each history: this server's cursor and each paired server's, by name. */
const MergedCursor = Schema.fromJsonString(Schema.Struct({ local: Schema.optionalKey(Schema.String), servers: Schema.Record(Schema.String, Schema.String) }))
const decodeMerged = Schema.decodeUnknownOption(MergedCursor)
const encodeMerged = Schema.encodeSync(MergedCursor)

type CountsInput = typeof threadsCounts.input.Type

/** Set for the counts under a merged `threads.countsWatch`, which adds the paired servers' own pushes: they add none again. */
const CountsMerged = Context.Reference<boolean>('notrecode/paired-servers/CountsMerged', { defaultValue: () => false })

type Stamped = Exclude<ThreadsEvent, { readonly _tag: 'Gone' }>

/** Only the server's own threads: a row it holds for yet another installation is that installation's to list. */
const ownRow = (thread: Thread) => !thread.id.startsWith(prefix) && !thread.id.startsWith('notre://')

export interface ServerThreadOptions {
  readonly servers: ReadonlyArray<WebServer>
  readonly links: Omit<ServerLinks, 'acting'>
  /** How long the list waits for one paired server before it uses that server's last-known rows. Default 1.5 s. */
  readonly listBudget?: Duration.Input | undefined
  /** How long a counts watch leaves a paired server that did not answer before it asks again. Default 10 s. */
  readonly recount?: Duration.Input | undefined
  /** Where each server's last first page is kept across restarts, and what it held when this generation started. */
  readonly store: ServerRowsStore
  readonly initial: ReadonlyMap<string, LastKnown>
}

/**
 * The owner's paired servers' threads beside this server's own (plugins/paired-servers/README.md): `threads.list` merges
 * each server's first rows, `threads.facts` asks the server that holds a row. Only a caller rooted at the owner gets
 * them, because each call spends the token the owner paired with; a guest or a paired device here never does.
 */
export const serverThreadContributions = (options: ServerThreadOptions): ReadonlyArray<Contribution> => {
  const budget = Duration.fromInputUnsafe(options.listBudget ?? '1500 millis')
  /** What each server last answered, so a server that goes quiet keeps its rows instead of dropping out of the list. */
  const lastKnown = new Map<string, ReadonlyArray<Thread>>([...options.initial].map(([server, known]) => [server, known.rows]))
  /** The page a server last answered, as a key: an unchanged page is not written again. */
  const savedKey = new Map<string, string>([...options.initial].map(([server, known]) => [server, pageKey(known.rows)]))
  const lastFacts = new Map<string, ThreadFacts>()

  /** A quiet server's last full first page, narrowed as the list asked; a later page has nothing to stand in for. */
  const lastKnownOf = (server: WebServer, input: typeof threadsList.input.Type) => ({
    rows: input.cursor === undefined ? (lastKnown.get(server.name) ?? []).filter(thread => StartedBy.keeps(thread.createdBy, input.startedBy)) : [],
    more: false,
  })

  const pageOf = (server: WebServer, input: typeof threadsList.input.Type) =>
    Effect.gen(function* () {
      const client = yield* options.links.client(server)
      const first = { localOnly: true, limit: input.limit ?? defaultPageSize }
      const paged = input.cursor === undefined ? first : { ...first, cursor: input.cursor }
      const archived = input.includeArchived === undefined ? paged : { ...paged, includeArchived: input.includeArchived }
      // The owner's own machine names its creators as this one does: it narrows its page itself, so its rows fill it (M77).
      const forwarded = input.startedBy === undefined ? archived : { ...archived, startedBy: StartedBy.refs(input.startedBy) }
      const answer = yield* client.invokeById(threadsList.id, forwarded, { readOnly: true })
      const page = yield* decodeList(answer)
      // The project is that machine's folder: nothing here can open it, so the row carries none.
      const rows = page.threads
        .filter(thread => ownRow(thread) && StartedBy.keeps(thread.createdBy, input.startedBy))
        .map(thread => ({ ...thread, id: ServerThreadIds.of(server.name, thread.id), project: null }))
      // A narrowed page is not what the server holds: only a full first page stands for it when it goes quiet.
      if (input.cursor === undefined && input.startedBy === undefined) {
        lastKnown.set(server.name, rows)
        const key = pageKey(rows)
        if (savedKey.get(server.name) !== key) {
          savedKey.set(server.name, key)
          yield* options.store.save(server.name, { rows, answeredAt: yield* Clock.currentTimeMillis })
        }
      }

      // Its page was cut at `limit`: more rows follow there even when this server holds none to page on (M77: a creator
      // who started threads on that machine only).
      return { rows, more: page.next !== null }
    }).pipe(
      Effect.timeoutOption(budget),
      Effect.map(Option.getOrElse(() => lastKnownOf(server, input))),
      Effect.orElseSucceed(() => lastKnownOf(server, input)),
      Effect.withSpan('server threads list', { attributes: { server: server.name } }),
    )

  const factsOf = (server: WebServer, ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const client = yield* options.links.client(server)
      const answer = yield* client.invokeById(threadsFacts.id, { threads: [...ids] }, { readOnly: true })
      const decoded = yield* decodeFacts(answer)

      return decoded.facts.map(each => {
        // Its threads carry no project here, so a parent's project says nothing about where they sit.
        const { parentElsewhere: _dropped, ...rest } = each
        const fact: ThreadFacts = {
          ...rest,
          thread: ServerThreadIds.of(server.name, each.thread),
          parent: each.parent === null ? null : ServerThreadIds.of(server.name, each.parent),
          host: server.name,
        }
        lastFacts.set(fact.thread, fact)
        return fact
      })
    }).pipe(
      Effect.timeoutOption(budget),
      Effect.map(Option.getOrElse((): ReadonlyArray<ThreadFacts> => [])),
      Effect.orElseSucceed((): ReadonlyArray<ThreadFacts> => []),
      Effect.withSpan('server threads facts', { attributes: { server: server.name, threads: ids.length } }),
    )

  /** A paired server's change as this server lists it: its rows under their routable id, its cursor kept apart. */
  const changeOf = (server: WebServer, event: ThreadsEvent): Stamped | undefined => {
    if (event._tag === 'Removed') return { _tag: 'Removed', thread: ServerThreadIds.of(server.name, event.thread) }
    if (event._tag !== 'Upserted' || !ownRow(event.thread)) return undefined
    return { _tag: 'Upserted', thread: { ...event.thread, id: ServerThreadIds.of(server.name, event.thread.id), project: null } }
  }

  /** A paired server's watch, from `since` when the merged cursor holds its place. */
  const watchOf = (server: WebServer, input: typeof threadsWatch.input.Type, since: string | undefined): Stream.Stream<ThreadsEvent> =>
    Stream.unwrap(
      Effect.map(Effect.exit(options.links.client(server)), linked => {
        if (Exit.isFailure(linked)) return Stream.empty
        const archived = input.includeArchived === undefined ? {} : { includeArchived: input.includeArchived }
        const forwarded = { localOnly: true, ...archived, ...(since === undefined ? {} : { since }) }
        return linked.value.stream(encodedOperation(threadsWatch.id, 'subscription'), forwarded).pipe(
          Stream.flatMap(answer => Stream.fromIterable(Option.toArray(decodeEvent(answer)))),
          // A link that ends (a refused token) ends only its own changes, never this server's list.
          Stream.catch(() => Stream.empty),
        )
      }),
    )

  /**
   * This server's watch merged with each paired server's. Every event carries a `resumeCursor` holding each history's
   * place, so a reconnect resumes them all; a paired server that cannot resume answers its list again, and this one
   * relists (`Gone`, then a fresh snapshot) for the page to read every row once more.
   */
  const mergedWatch = <E, R>(next: (input: typeof threadsWatch.input.Type) => Stream.Stream<ThreadsEvent, E, R>, input: typeof threadsWatch.input.Type) =>
    Stream.unwrap(
      Effect.sync(() => {
        const { since, ...fresh } = input
        // A cursor of this server alone (an older page) names no paired server: each of them opens on its list.
        const from: typeof MergedCursor.Type | undefined =
          since === undefined ? undefined : Option.getOrElse(decodeMerged(since), () => ({ local: since, servers: {} }))
        let local = from?.local
        const places = new Map(Object.entries(from?.servers ?? {}))
        const resumeCursor = () => encodeMerged({ ...(local === undefined ? {} : { local }), servers: Object.fromEntries(places) })
        const stamped = (event: Stamped): ThreadsEvent => ({ ...event, resumeCursor: resumeCursor() })
        const bookmark = (): Stream.Stream<ThreadsEvent> =>
          local === undefined ? Stream.empty : Stream.succeed<ThreadsEvent>({ _tag: 'Bookmark', cursor: local, resumeCursor: resumeCursor() })
        const relist = Stream.concat(
          Stream.succeed<ThreadsEvent>({ _tag: 'Gone' }),
          next(fresh).pipe(
            Stream.take(1),
            Stream.map(event => (event._tag === 'Gone' ? event : stamped(event))),
          ),
        )
        const own = next(local === undefined ? fresh : { ...fresh, since: local }).pipe(
          Stream.map(event => {
            if (event._tag === 'Gone') return event
            local = event.resumeCursor ?? event.cursor ?? local
            return stamped(event)
          }),
        )
        const paired = (server: WebServer) => {
          let opening = !places.has(server.name)
          return watchOf(server, fresh, places.get(server.name)).pipe(
            Stream.flatMap((event): Stream.Stream<ThreadsEvent, E, R> => {
              if (event._tag === 'Gone') return Stream.empty
              if (event.cursor !== undefined) places.set(server.name, event.cursor)
              if (event._tag === 'Bookmark') return bookmark()
              if (event._tag === 'Snapshot' && !opening) return relist
              if (event._tag === 'Snapshot') {
                opening = false
                return bookmark()
              }
              const change = changeOf(server, event)
              return change === undefined ? Stream.empty : Stream.succeed(stamped(change))
            }),
          )
        }

        return Stream.merge(own, Stream.mergeAll(options.servers.map(paired), { concurrency: 'unbounded' }))
      }),
    )

  /** What each server last counted for the same creators: a server that goes quiet keeps its counts, as it keeps its rows. */
  const lastCounts = new Map<string, ThreadCounts>()
  const countsKey = (server: WebServer, input: CountsInput) =>
    JSON.stringify([server.name, input.startedBy === undefined ? null : StartedBy.refs(input.startedBy)])
  const lastCountsOf = (input: CountsInput) =>
    options.servers.flatMap(server => {
      const counts = lastCounts.get(countsKey(server, input))
      return counts === undefined ? [] : [{ name: server.name, counts }]
    })

  /** What a paired server is asked: its own threads alone, the ones open here under the ids it knows them by. */
  const countsAsked = (server: WebServer, input: CountsInput) => {
    const open = (input.open ?? []).flatMap(thread => {
      const parsed = ServerThreadIds.parse(thread)
      return parsed?.server === server.name ? [parsed.id] : []
    })
    const own = { localOnly: true, ...(open.length === 0 ? {} : { open }) }
    return input.startedBy === undefined ? own : { ...own, startedBy: StartedBy.refs(input.startedBy) }
  }

  /** A paired server's counts under this server's ids; none when it cannot be read or counted creators nobody asked for. */
  const readCounts = (server: WebServer, input: CountsInput, answer: unknown): ReadonlyArray<ThreadCounts> =>
    Option.match(decodeCounts(answer), {
      onNone: () => [],
      onSome: counts => {
        if (input.startedBy !== undefined && counts.narrowed !== true) return []
        const named = (entry: ThreadCounts['activeSubagents'][number]) => ({
          thread: ServerThreadIds.of(server.name, entry.thread),
          ancestors: entry.ancestors.map(ancestor => ServerThreadIds.of(server.name, ancestor)),
        })
        const routed: ThreadCounts = {
          ...counts,
          activeSubagents: counts.activeSubagents.map(named),
          runningThreads: counts.runningThreads.map(named),
          subagents: counts.subagents.map(entry => ({ ...entry, thread: ServerThreadIds.of(server.name, entry.thread) })),
        }
        lastCounts.set(countsKey(server, input), routed)
        return [routed]
      },
    })

  const askCounts = (server: WebServer, input: CountsInput) =>
    Effect.gen(function* () {
      const client = yield* options.links.client(server)
      readCounts(server, input, yield* client.invokeById(threadsCounts.id, countsAsked(server, input), { readOnly: true }))
    }).pipe(Effect.timeoutOption(budget), Effect.ignore, Effect.withSpan('server threads counts', { attributes: { server: server.name } }))

  /** A paired server's counts as it pushes them: it counts its own threads, so nothing here waits on it or asks it again. */
  const pushedCounts = (server: WebServer, input: CountsInput) =>
    Stream.unwrap(
      Effect.map(options.links.client(server), client =>
        client.stream(encodedOperation(threadsCountsWatch.id, 'subscription'), countsAsked(server, input)).pipe(
          // A server that refuses (an older notrecode) is not asked again.
          Stream.catchTag('OperationDenied', () => Stream.empty),
        ),
      ),
    ).pipe(
      Stream.filter(answer => readCounts(server, input, answer).length > 0),
      Stream.retry(Schedule.spaced(options.recount ?? '10 seconds')),
      Stream.catch(() => Stream.empty),
    )

  /** This server's counts merged with each paired server's: one more push whenever either side's move. */
  const mergedCounts = <E, R>(own: Stream.Stream<ThreadCounts, E, R>, input: CountsInput) =>
    Stream.unwrap(
      Effect.sync(() => {
        let local: ThreadCounts | undefined
        // Nothing before this server's own counts: a paired server's alone would read as the whole list's.
        const merged = () => (local === undefined ? [] : [ThreadTally.merge(local, lastCountsOf(input))])
        const here = own.pipe(
          Stream.provideService(CountsMerged, true),
          Stream.map(counts => {
            local = counts
            return merged()
          }),
        )
        const there = Stream.mergeAll(
          options.servers.map(server => pushedCounts(server, input).pipe(Stream.map(merged))),
          { concurrency: 'unbounded' },
        )

        return Stream.merge(here, there, { haltStrategy: 'left' }).pipe(Stream.flatMap(counts => Stream.fromIterable(counts)))
      }),
    )

  /** Whether the counts asked for are the list's own with paired servers in it, for the one caller who has them. */
  const countsPaired = (input: CountsInput) =>
    options.servers.length === 0 || input.project !== undefined || input.localOnly === true ? Effect.succeed(false) : callerRootedAtOwner

  return [
    contribute(threadsCountsWatch).around({
      name: 'server-threads',
      band: 'outermost',
      wrap: next => input => Stream.unwrap(Effect.map(countsPaired(input), paired => (paired ? mergedCounts(next(input), input) : next(input)))),
    }),
    contribute(threadsCounts).finalize({
      name: 'server-threads',
      band: 'outermost',
      map: (output, input) =>
        Effect.gen(function* () {
          if ((yield* CountsMerged) || !(yield* countsPaired(input))) return output
          yield* Effect.forEach(options.servers, server => askCounts(server, input), { concurrency: 'unbounded', discard: true })

          return ThreadTally.merge(output, lastCountsOf(input))
        }),
    }),
    contribute(threadsMarkAllRead).around({
      name: 'server-threads',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          const here = yield* next(input)
          if (!(yield* countsPaired(input))) return here
          // The Unread preset lists and counts their rows too; a server that does not answer keeps its rows unread.
          const there = yield* Effect.forEach(
            options.servers,
            server =>
              Effect.flatMap(options.links.client(server), client => client.invokeById(threadsMarkAllRead.id, { localOnly: true })).pipe(
                Effect.timeoutOption(budget),
                Effect.map(answer => Option.match(Option.flatMap(answer, decodeMarked), { onNone: () => 0, onSome: read => read.marked })),
                Effect.orElseSucceed(() => 0),
                Effect.withSpan('server threads mark all read', { attributes: { server: server.name } }),
              ),
            { concurrency: 'unbounded' },
          )

          return { marked: there.reduce((total, marked) => total + marked, here.marked) }
        }),
    }),
    contribute(threadsWatch).around({
      name: 'server-threads',
      band: 'outermost',
      wrap: next => input =>
        Stream.unwrap(
          Effect.map(callerRootedAtOwner, owner =>
            !owner || options.servers.length === 0 || input.project !== undefined || input.localOnly === true ? next(input) : mergedWatch(next, input),
          ),
        ),
    }),
    contribute(threadsList).finalize({
      name: 'server-threads',
      band: 'outermost',
      map: (output, input) =>
        Effect.gen(function* () {
          if (
            options.servers.length === 0 ||
            input.project !== undefined ||
            input.projects !== undefined ||
            input.parent !== undefined ||
            input.localOnly === true
          )
            return output
          if (!(yield* callerRootedAtOwner)) return output
          const remote = yield* Effect.forEach(options.servers, server => pageOf(server, input), { concurrency: 'unbounded' })

          return ThreadPages.merge({
            local: output,
            remote: remote.flatMap(page => page.rows),
            remoteMore: remote.some(page => page.more),
            limit: input.limit ?? defaultPageSize,
            cursor: input.cursor,
            includeArchived: input.includeArchived === true,
          })
        }),
    }),
    contribute(threadsFacts).finalize({
      name: 'server-threads',
      band: 'outermost',
      map: (output, input) =>
        Effect.gen(function* () {
          const byServer = new Map<string, Array<string>>()
          for (const thread of input.threads) {
            const parsed = ServerThreadIds.parse(thread)
            if (parsed === undefined) continue
            byServer.set(parsed.server, [...(byServer.get(parsed.server) ?? []), parsed.id])
          }
          if (byServer.size === 0 || !(yield* callerRootedAtOwner)) return output
          const asked = options.servers.filter(server => byServer.has(server.name))
          const answered = (yield* Effect.forEach(asked, server => factsOf(server, byServer.get(server.name) ?? []), { concurrency: 'unbounded' })).flat()

          const fresh = new Map(answered.map(fact => [fact.thread, fact]))
          return {
            facts: output.facts.map(fact => {
              const parsed = ServerThreadIds.parse(fact.thread)
              if (parsed === undefined) return fact
              return fresh.get(fact.thread) ?? lastFacts.get(fact.thread) ?? { ...fact, host: parsed.server }
            }),
          }
        }),
    }),
  ]
}
