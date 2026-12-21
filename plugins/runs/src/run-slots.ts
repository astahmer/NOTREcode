import { Deferred, Effect } from 'effect'

interface SlotWaiter {
  readonly runId: string
  readonly createdAt: number
  readonly turn: Deferred.Deferred<'go' | 'gone'>
  granted: boolean
}

/**
 * This process's agent-turn slots (`maxRunningTurns`): how many turns it drives now and the turns waiting for one, oldest
 * first. Shared by every plugin generation on one database, so a config apply neither forgets a running turn nor drops a
 * waiting one; each generation sets the cap it was configured with.
 */
interface SlotPool {
  limit: number | undefined
  busy: number
  readonly waiting: Array<SlotWaiter>
}

const hasFreeSlot = (pool: SlotPool) => pool.limit === undefined || pool.busy < pool.limit

const grantFreeSlots = Effect.fn('run slots grant')(function* (pool: SlotPool) {
  while (hasFreeSlot(pool)) {
    const next = pool.waiting.shift()
    if (next === undefined) return
    pool.busy += 1
    next.granted = true
    yield* Deferred.succeed(next.turn, 'go')
  }
})

const releaseSlot = (pool: SlotPool) =>
  Effect.suspend(() => {
    pool.busy = Math.max(0, pool.busy - 1)
    return grantFreeSlots(pool)
  })

/** A new cap applies at once: raising or removing it starts the turns it now admits. */
const setLimit = (input: { readonly pool: SlotPool; readonly limit: number | undefined }) =>
  Effect.suspend(() => {
    input.pool.limit = input.limit
    return grantFreeSlots(input.pool)
  })

const isWaiting = (input: { readonly pool: SlotPool; readonly runId: string }) => input.pool.waiting.some(waiter => waiter.runId === input.runId)

/** Takes a waiting run out of the line (it settled without a slot, e.g. a cancel): its wait ends with `onGone`. */
const withdraw = (input: { readonly pool: SlotPool; readonly runId: string }) =>
  Effect.suspend(() => {
    const index = input.pool.waiting.findIndex(waiter => waiter.runId === input.runId)
    const [waiter] = index === -1 ? [] : input.pool.waiting.splice(index, 1)
    return waiter === undefined ? Effect.void : Deferred.succeed(waiter.turn, 'gone')
  })

/**
 * Runs `use` holding one slot, waiting in line (oldest `createdAt` first) while none is free. A run withdrawn while it
 * waits gets `onGone` instead. An interrupted wait leaves the line; a granted slot is always given back.
 */
const withSlot = <A, E, R, A2, E2, R2>(input: {
  readonly pool: SlotPool
  readonly runId: string
  readonly createdAt: number
  readonly use: Effect.Effect<A, E, R>
  readonly onGone: Effect.Effect<A2, E2, R2>
}): Effect.Effect<A | A2, E | E2, R | R2> =>
  Effect.uninterruptibleMask(restore =>
    Effect.suspend((): Effect.Effect<A | A2, E | E2, R | R2> => {
      const pool = input.pool
      if (pool.waiting.length === 0 && hasFreeSlot(pool)) {
        pool.busy += 1
        return restore(input.use).pipe(Effect.ensuring(releaseSlot(pool)))
      }
      const waiter: SlotWaiter = { runId: input.runId, createdAt: input.createdAt, turn: Deferred.makeUnsafe<'go' | 'gone'>(), granted: false }
      const after = pool.waiting.findIndex(other => other.createdAt > waiter.createdAt)
      pool.waiting.splice(after === -1 ? pool.waiting.length : after, 0, waiter)
      const leaveLine = Effect.suspend(() => {
        if (waiter.granted) return releaseSlot(pool)
        const index = pool.waiting.indexOf(waiter)
        if (index !== -1) pool.waiting.splice(index, 1)
        return Effect.void
      })
      return restore(Deferred.await(waiter.turn)).pipe(
        Effect.onInterrupt(() => leaveLine),
        Effect.flatMap((turn): Effect.Effect<A | A2, E | E2, R | R2> =>
          turn === 'gone' ? restore(input.onGone) : restore(input.use).pipe(Effect.ensuring(releaseSlot(pool))),
        ),
      )
    }),
  )

/** The agent-turn slot pool `maxRunningTurns` sets the size of. */
export class RunSlots {
  /** What `runs.get` and `runs.list` say about a queued turn that waits for a free slot. */
  static readonly waitingReason = 'waiting for a run slot'
  static readonly make = (): SlotPool => ({ limit: undefined, busy: 0, waiting: [] })
  static readonly setLimit = setLimit
  static readonly isWaiting = isWaiting
  static readonly withdraw = withdraw
  static readonly withSlot = withSlot
}

export type { SlotPool }
