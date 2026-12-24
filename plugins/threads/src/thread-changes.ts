import { Effect, Stream, SubscriptionRef } from 'effect'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import type { Thread } from './contracts.ts'

/** What a change took the thread out of: the threads without a folder (it was given one), or the store (a purge). */
export type ThreadLeft = 'no-folder' | 'store'

/** One change to the thread collection, at the revision it moved the history to. */
export interface ThreadChange {
  readonly revision: number
  readonly thread: Thread
  readonly left?: ThreadLeft | undefined
}

/** Where a `since` cursor lands: after a kept revision, or out of the kept history (another generation, or too old). */
type ResumePoint = { readonly _tag: 'After'; readonly revision: number } | { readonly _tag: 'Gone' }

/**
 * The thread collection's change history in this process: a revision per change, in the order the bus delivered them,
 * and the newest `retained` of them. A cursor names the generation it came from, so one from before a restart (or a
 * history that lost changes) never resumes into this one.
 */
export interface ThreadChanges {
  /** The newest revision; 0 before any change. */
  readonly head: Effect.Effect<number>
  /** Every revision as it is reached. */
  readonly heads: Stream.Stream<number>
  readonly record: (change: Omit<ThreadChange, 'revision'>) => Effect.Effect<void>
  /** The history lost changes (the bus dropped some): every cursor handed out so far answers `Gone`. */
  readonly reset: Effect.Effect<void>
  /** The kept changes after `revision`, oldest first; `undefined` when some of them were dropped. */
  readonly after: (revision: number) => Effect.Effect<ReadonlyArray<ThreadChange> | undefined>
  readonly cursorOf: (revision: number) => string
  readonly resumePoint: (cursor: string) => Effect.Effect<ResumePoint>
  /** How many revisions a watcher may lag behind the head before a quiet scope needs a bookmark. */
  readonly retained: number
}

const gone: ResumePoint = { _tag: 'Gone' }

const newGeneration = () => WallClock.randomId().slice(0, 8)

const make = Effect.fn('thread changes make')(function* (options: { readonly retained: number }) {
  const head = yield* SubscriptionRef.make(0)
  const kept: Array<ThreadChange> = []
  let generation = newGeneration()

  const floorOf = (revision: number) => revision - kept.length
  const after = (revision: number) =>
    Effect.map(SubscriptionRef.get(head), current => {
      if (revision < floorOf(current) || revision > current) return undefined
      return kept.slice(kept.length - (current - revision))
    })
  const record = (change: Omit<ThreadChange, 'revision'>) =>
    SubscriptionRef.update(head, current => {
      kept.push({ ...change, revision: current + 1 })
      if (kept.length > options.retained) kept.shift()
      return current + 1
    })
  const resumePoint = (cursor: string) =>
    Effect.map(SubscriptionRef.get(head), (current): ResumePoint => {
      const split = cursor.lastIndexOf(':')
      if (split < 0 || cursor.slice(0, split) !== generation) return gone
      const revision = Number(cursor.slice(split + 1))
      if (!Number.isSafeInteger(revision) || revision < floorOf(current) || revision > current) return gone
      return { _tag: 'After', revision }
    })

  const reset = SubscriptionRef.update(head, current => {
    kept.length = 0
    generation = newGeneration()
    return current + 1
  })

  return {
    head: SubscriptionRef.get(head),
    heads: SubscriptionRef.changes(head),
    record,
    reset,
    after,
    cursorOf: revision => `${generation}:${revision}`,
    resumePoint,
    retained: options.retained,
  } satisfies ThreadChanges
})

export const ThreadChanges = { make }
