import type { TransportClient } from '@notrecode/transport/client'
import { Deferred, Effect } from 'effect'
import { Connection } from './client.ts'

type Batch<Item, E> = { readonly ids: Set<string>; readonly answer: Deferred.Deferred<ReadonlyMap<string, Item>, E> }

/**
 * One read per page instead of one per row: every row of a drawn page that asks for its own item of `group` (a turn's
 * summary, a turn's subagents) within `windowMs` joins one `read` over all their ids, sorted so the same page asks with
 * the same input again and the transport's `keep` answers it. On a busy server a 50-row page asked 50 times.
 */
export const pageBatch = <Item, E>(options: {
  readonly read: (request: { readonly group: string; readonly ids: ReadonlyArray<string> }) => Effect.Effect<ReadonlyMap<string, Item>, E>
  readonly max: number
  readonly windowMs?: number
}) => {
  const pending = new Map<string, Batch<Item, E>>()
  const flush = (group: string, batch: Batch<Item, E>) =>
    Effect.suspend(() => {
      if (pending.get(group) === batch) pending.delete(group)
      return Deferred.into(options.read({ group, ids: [...batch.ids].sort() }), batch.answer)
    })

  return (request: { readonly group: string; readonly id: string }): Effect.Effect<Item | undefined, E> =>
    Effect.gen(function* () {
      const open = pending.get(request.group)
      const batch = open ?? { ids: new Set<string>(), answer: yield* Deferred.make<ReadonlyMap<string, Item>, E>() }
      if (open === undefined) {
        pending.set(request.group, batch)
        yield* Effect.forkDetach(Effect.sleep(options.windowMs ?? 16).pipe(Effect.andThen(flush(request.group, batch))))
      }
      batch.ids.add(request.id)
      if (batch.ids.size >= options.max) pending.delete(request.group)
      const answer = yield* Deferred.await(batch.answer)

      return answer.get(request.id)
    })
}

/**
 * One batcher per connection, so two connections' rows never share a read. Every slot item gets its own copy of the page's
 * client, so the batcher is kept under the connection those copies share: kept under the copy, each row asked alone. Its
 * reads go through the copy of the first row that asked.
 */
export const perConnection = <Batcher>(make: (client: TransportClient) => Batcher) => {
  const made = new WeakMap<TransportClient, Batcher>()
  return (client: TransportClient): Batcher => {
    const connection = Connection.of(client)
    const known = made.get(connection)
    if (known !== undefined) return known
    const batcher = make(client)
    made.set(connection, batcher)
    return batcher
  }
}
