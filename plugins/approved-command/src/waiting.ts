import { WaitingRequest } from './contracts.ts'
import { Deferred, Effect, Ref } from 'effect'

/**
 * The requests waiting for a fingerprint right now, in this plugin's generation: one per machine at most, listed by
 * `approvedCommand.pending` and answerable from any device through `approvedCommand.refuse`. A request lives only
 * while its exchange runs, so nothing waits after a restart.
 */

export interface WaitingEntry {
  readonly request: WaitingRequest
  /** The one line that goes to the helper: the window's answer, or a refusal. The first to settle wins. */
  readonly answer: Deferred.Deferred<string>
}

interface WaitingAnswer {
  readonly request: WaitingRequest
  /** False when the approval window or another refusal had already answered it before this line arrived. */
  readonly applied: boolean
}

export interface WaitingTable {
  readonly publish: (entry: WaitingEntry) => Effect.Effect<void>
  readonly forget: (id: string) => Effect.Effect<void>
  /** Answers the request with `line`; undefined when that id does not wait, `applied` false when it was already answered. */
  readonly answer: (id: string, line: string) => Effect.Effect<WaitingAnswer | undefined>
  readonly list: Effect.Effect<ReadonlyArray<WaitingRequest>>
  /** The machines an exchange is running for, so a second request is refused at once instead of queueing. */
  readonly claim: (machine: string) => Effect.Effect<boolean>
  readonly release: (machine: string) => Effect.Effect<void>
}

export const makeWaitingTable = Effect.gen(function* () {
  const entries = yield* Ref.make<ReadonlyMap<string, WaitingEntry>>(new Map())
  const busy = yield* Ref.make<ReadonlySet<string>>(new Set())

  return {
    publish: entry => Ref.update(entries, all => new Map(all).set(entry.request.id, entry)),
    forget: id =>
      Ref.update(entries, all => {
        const next = new Map(all)
        next.delete(id)
        return next
      }),
    answer: (id, line) =>
      Effect.gen(function* () {
        const all = yield* Ref.get(entries)
        const entry = all.get(id)
        if (entry === undefined) return undefined
        const applied = yield* Deferred.succeed(entry.answer, line)
        yield* Ref.update(entries, current => {
          const next = new Map(current)
          next.delete(id)
          return next
        })

        return { request: entry.request, applied }
      }),
    list: Ref.get(entries).pipe(Effect.map(all => [...all.values()].map(entry => entry.request))),
    claim: machine => Ref.modify(busy, (all): readonly [boolean, ReadonlySet<string>] => (all.has(machine) ? [false, all] : [true, new Set(all).add(machine)])),
    release: machine =>
      Ref.update(busy, all => {
        const next = new Set(all)
        next.delete(machine)
        return next
      }),
  } satisfies WaitingTable
})
