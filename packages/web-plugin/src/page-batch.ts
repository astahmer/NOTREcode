import type { TransportClient } from '@notrecode/transport/client'
import { Deferred, Effect } from 'effect'
import { Connection } from './client.ts'

type Batch<Item, E> = { readonly ids: Set<string>; readonly answer: Deferred.Deferred<ReadonlyMap<string, Item>, E> }

/**
 * One read per page instead of one per row: every row of a drawn page that asks for its own item of `group` (a turn's
 * summary, a turn's subagents) within `windowMs` joins one `read` over all their ids. On a busy server a 50-row page
 * asked 50 times.
 *
 * A group has one read under way at a time: rows a scroll draws meanwhile gather into the next one, so a slow server gets
 * one larger read, not one per step. A row that asks during a read is never answered by it, because its item may have
 * changed since that read began. `settled` names the items that no longer change: the last `most` of them are remembered
 * and never read again.
 */
export const pageBatch = <Item, E>(options: {
  readonly read: (request: { readonly group: string; readonly ids: ReadonlyArray<string> }) => Effect.Effect<ReadonlyMap<string, Item>, E>
  readonly max: number
  readonly windowMs?: number
  readonly settled?: { readonly when: (item: Item) => boolean; readonly most: number }
}) => {
  const waiting = new Map<string, Array<Batch<Item, E>>>()
  const remembered = new Map<string, Item>()
  const keyOf = (group: string, id: string) => `${group}\u0000${id}`

  const remember = (group: string, answer: ReadonlyMap<string, Item>) => {
    const settled = options.settled
    if (settled === undefined) return
    for (const [id, item] of answer) if (settled.when(item)) remembered.set(keyOf(group, id), item)
    for (const oldest of remembered.keys()) {
      if (remembered.size <= settled.most) return
      remembered.delete(oldest)
    }
  }

  /** Reads the batches of a group one after another until no row waits. */
  const drain = (group: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      const batch = waiting.get(group)?.shift()
      if (batch === undefined) return Effect.sync(() => waiting.delete(group))
      const read = options.read({ group, ids: [...batch.ids].sort() }).pipe(Effect.tap(answer => Effect.sync(() => remember(group, answer))))
      return Deferred.into(read, batch.answer).pipe(Effect.andThen(drain(group)))
    })

  return (request: { readonly group: string; readonly id: string }): Effect.Effect<Item | undefined, E> =>
    Effect.gen(function* () {
      const known = remembered.get(keyOf(request.group, request.id))
      if (known !== undefined) return known
      const batches = waiting.get(request.group)
      const last = batches?.at(-1)
      const open = last !== undefined && (last.ids.size < options.max || last.ids.has(request.id)) ? last : undefined
      const batch = open ?? { ids: new Set<string>(), answer: Deferred.makeUnsafe<ReadonlyMap<string, Item>, E>() }
      batch.ids.add(request.id)
      if (open === undefined) batches?.push(batch)
      if (batches === undefined) {
        waiting.set(request.group, [batch])
        yield* Effect.forkDetach(Effect.sleep(options.windowMs ?? 16).pipe(Effect.andThen(drain(request.group))))
      }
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
