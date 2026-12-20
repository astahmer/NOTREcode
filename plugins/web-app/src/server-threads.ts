import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { callerRootedAtOwner } from '@notrecode/kernel/invocation'
import type { WebServer } from '@notrecode/runtime-contracts/servers'
import { type Thread, ThreadsEvent, threadsList, threadsWatch } from '@notrecode/threads/contracts'
import { type ThreadFacts, threadsFacts } from '@notrecode/threads/facts'
import { ThreadPages } from '@notrecode/threads/page-merge'
import { Clock, Duration, Effect, Exit, Option, Schema, Stream } from 'effect'
import { encodedOperation } from '@notrecode/transport/client'
import type { ServerLinks } from './server-links.ts'
import type { LastKnown, ServerRowsStore } from './server-rows-store.ts'
import { ServerThreadIds } from './server-thread-ids.ts'

const prefix = ServerThreadIds.prefix

const defaultPageSize = 50

const pageKey = (rows: ReadonlyArray<Thread>) => rows.map(row => `${row.id}@${row.updatedAt}:${row.title}:${row.archivedAt ?? ''}`).join('|')

const decodeList = Schema.decodeUnknownEffect(Schema.toCodecJson(threadsList.output))
const decodeFacts = Schema.decodeUnknownEffect(Schema.toCodecJson(threadsFacts.output))
const decodeEvent = Schema.decodeUnknownOption(Schema.toCodecJson(ThreadsEvent))

/** Only the server's own threads: a row it holds for yet another installation is that installation's to list. */
const ownRow = (thread: Thread) => !thread.id.startsWith(prefix) && !thread.id.startsWith('notre://')

export interface ServerThreadOptions {
  readonly servers: ReadonlyArray<WebServer>
  readonly links: ServerLinks
  /** How long the list waits for one paired server before it uses that server's last-known rows. Default 1.5 s. */
  readonly listBudget?: Duration.Input | undefined
  /** Where each server's last first page is kept across restarts, and what it held when this generation started. */
  readonly store: ServerRowsStore
  readonly initial: ReadonlyMap<string, LastKnown>
}

/**
 * The owner's paired servers' threads beside this server's own (plugins/web-app/README.md): `threads.list` merges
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

  const pageOf = (server: WebServer, input: typeof threadsList.input.Type) =>
    Effect.gen(function* () {
      const client = yield* options.links.client(server)
      const first = { localOnly: true, limit: input.limit ?? defaultPageSize }
      const paged = input.cursor === undefined ? first : { ...first, cursor: input.cursor }
      const forwarded = input.includeArchived === undefined ? paged : { ...paged, includeArchived: input.includeArchived }
      const answer = yield* client.invokeById(threadsList.id, forwarded, { readOnly: true })
      const page = yield* decodeList(answer)
      // The project is that machine's folder: nothing here can open it, so the row carries none.
      const rows = page.threads.filter(ownRow).map(thread => ({ ...thread, id: ServerThreadIds.of(server.name, thread.id), project: null }))
      if (input.cursor === undefined) {
        lastKnown.set(server.name, rows)
        const key = pageKey(rows)
        if (savedKey.get(server.name) !== key) {
          savedKey.set(server.name, key)
          yield* options.store.save(server.name, { rows, answeredAt: yield* Clock.currentTimeMillis })
        }
      }

      return rows
    }).pipe(
      Effect.timeoutOption(budget),
      Effect.map(Option.getOrElse(() => (input.cursor === undefined ? (lastKnown.get(server.name) ?? []) : []))),
      Effect.orElseSucceed(() => (input.cursor === undefined ? (lastKnown.get(server.name) ?? []) : [])),
      Effect.withSpan('server threads list', { attributes: { server: server.name } }),
    )

  const factsOf = (server: WebServer, ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const client = yield* options.links.client(server)
      const answer = yield* client.invokeById(threadsFacts.id, { threads: [...ids] }, { readOnly: true })
      const decoded = yield* decodeFacts(answer)

      return decoded.facts.map(each => {
        const fact: ThreadFacts = {
          ...each,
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

  /** One event a paired server's watch sent, as this server lists it; its snapshot is its own list, so it adds nothing. */
  const changeOf = (server: WebServer, answer: Schema.Json): ReadonlyArray<ThreadsEvent> => {
    const event = decodeEvent(answer)
    // Its cursors name its own history, never this one's, so none is passed on.
    if (Option.isNone(event) || event.value._tag === 'Snapshot' || event.value._tag === 'Gone' || event.value._tag === 'Bookmark') return []
    if (event.value._tag === 'Removed') return [{ _tag: 'Removed', thread: ServerThreadIds.of(server.name, event.value.thread) }]
    const thread = event.value.thread
    return ownRow(thread) ? [{ _tag: 'Upserted', thread: { ...thread, id: ServerThreadIds.of(server.name, thread.id), project: null } }] : []
  }

  const withoutSince = ({ since: _since, ...input }: typeof threadsWatch.input.Type) => input

  /** A paired server's changes in this server's terms; its snapshots are its own list and never replace this one. */
  const changesOf = (server: WebServer, input: typeof threadsWatch.input.Type): Stream.Stream<ThreadsEvent> =>
    Stream.unwrap(
      Effect.map(Effect.exit(options.links.client(server)), linked => {
        if (Exit.isFailure(linked)) return Stream.empty
        const forwarded = input.includeArchived === undefined ? { localOnly: true } : { localOnly: true, includeArchived: input.includeArchived }
        return linked.value.stream(encodedOperation(threadsWatch.id, 'subscription'), forwarded).pipe(
          Stream.flatMap(answer => Stream.fromIterable(changeOf(server, answer))),
          // A link that ends (a refused token) ends only its own changes, never this server's list.
          Stream.catch(() => Stream.empty),
        )
      }),
    )

  return [
    contribute(threadsWatch).around({
      name: 'server-threads',
      band: 'outermost',
      wrap: next => input =>
        Stream.unwrap(
          Effect.map(callerRootedAtOwner, owner =>
            !owner || options.servers.length === 0 || input.project !== undefined || input.localOnly === true
              ? next(input)
              : Stream.merge(
                  // A paired server's changes cannot resume from this one's cursor: a reconnect starts from a snapshot.
                  next(withoutSince(input)),
                  Stream.mergeAll(
                    options.servers.map(server => changesOf(server, input)),
                    { concurrency: 'unbounded' },
                  ),
                ),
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
            remote: remote.flat(),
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
