import { Effect, Option, Ref } from 'effect'
import { type Fields, type PullPage, type RemoteEntity, SyncRemoteDuplicate, SyncRemoteLost, type WriteRequest } from './contracts.ts'

/**
 * An in-memory remote for consumers' tests, behaving like a tracker that accepts a client id on create (Linear's
 * `IssueCreateInput.id`): a create's id is its idempotency key, a second create with that key is refused, and a write
 * can be made to lose its answer after it took effect — the crash every outbox must survive. Versions are a counter.
 */
export const makeMemoryRemote = Effect.fn('sync memory remote make')(function* (options: { readonly pageSize?: number } = {}) {
  const pageSize = options.pageSize ?? 50
  const entities = yield* Ref.make(new Map<string, RemoteEntity>())
  const clock = yield* Ref.make(0)
  const loseAnswer = yield* Ref.make(false)
  const calls = yield* Ref.make<ReadonlyArray<WriteRequest>>([])

  const nextVersion = Ref.updateAndGet(clock, value => value + 1).pipe(Effect.map(value => `v${value}`))

  const put = (remoteId: string, fields: Fields) =>
    Effect.gen(function* () {
      const entity: RemoteEntity = { remoteId, version: yield* nextVersion, fields }
      yield* Ref.update(entities, map => new Map(map).set(remoteId, entity))

      return entity
    })

  const apply = (request: WriteRequest) =>
    Effect.gen(function* () {
      const current = (yield* Ref.get(entities)).get(request.remoteId ?? request.idempotencyKey)
      if (request.op === 'create') {
        if (current !== undefined)
          return yield* new SyncRemoteDuplicate({
            remoteId: current.remoteId,
            message: `an entity with client id ${request.idempotencyKey} already exists`,
            hint: 'Read it back by that id and confirm the write instead of creating it again.',
          })
        return yield* put(request.idempotencyKey, request.patch)
      }
      const fields = current?.fields ?? {}
      return yield* put(request.remoteId ?? request.idempotencyKey, request.op === 'archive' ? { ...fields, archived: true } : { ...fields, ...request.patch })
    })

  /** Applies a write; when told to, applies it and then loses the answer, so the caller cannot tell it happened. */
  const write = (request: WriteRequest) =>
    Effect.gen(function* () {
      yield* Ref.update(calls, list => [...list, request])
      const written = yield* apply(request)
      if (yield* Ref.getAndSet(loseAnswer, false))
        return yield* new SyncRemoteLost({ message: 'the connection closed before the answer arrived', hint: 'Read the entity back before sending again.' })

      return written
    })

  const read = (input: { readonly remoteId: string }) => Effect.map(Ref.get(entities), map => Option.fromNullishOr(map.get(input.remoteId)))

  const pull = (input: { readonly cursor: string | null }): Effect.Effect<PullPage> =>
    Effect.map(Ref.get(entities), map => {
      const all = [...map.values()]
      const start = input.cursor === null ? 0 : Number(input.cursor)
      const items = all.slice(start, start + pageSize)
      const end = start + items.length
      return { items, cursor: end < all.length ? String(end) : null, complete: end >= all.length }
    })

  /** Someone edits the entity on the remote side, as a person would in the tracker's own UI. */
  const edit = (remoteId: string, fields: Fields) =>
    Effect.flatMap(read({ remoteId }), found =>
      put(remoteId, {
        ...Option.getOrElse(
          Option.map(found, entity => entity.fields),
          () => ({}),
        ),
        ...fields,
      }),
    )

  return { write, read, pull, edit, calls: Ref.get(calls), loseNextAnswer: Ref.set(loseAnswer, true) }
})
