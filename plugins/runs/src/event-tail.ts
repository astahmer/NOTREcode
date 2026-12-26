import { Effect, Semaphore } from 'effect'
import type { EventRow, Journal } from './journal.ts'

type EventReads = Pick<Journal, 'events' | 'threadEvents' | 'latestSeq'>

/** What a watcher asks for: one run's events, a thread's (its subagents' included), or every run's. */
export type EventFilter = { readonly runId?: string | undefined; readonly threadId?: string | undefined }

/** `next` is how far the read looked: the cursor of the watcher's next one. */
export type EventPage = { readonly rows: ReadonlyArray<EventRow>; readonly next: number }

/** How many events the tail reads at once. A watcher further behind than that reads the journal itself. */
const catchUpLimit = 256
/** How many events stay in memory: enough for watchers a few bursts behind each other. */
const kept = 512

/**
 * The newest events of the journal, read once for every `runs.watch` of this process. Each watcher used to read each
 * event itself, twice (the event, then nothing more): 20 agents at work made 22,721 reads of `run_events` in 30 s
 * (2026-12-23). A watcher the tail does not reach back to reads the journal until it caught up.
 */
export const makeEventTail = () => {
  const lock = Semaphore.makeUnsafe(1)
  /** Every event in `(from, to]`; `undefined` until the first watcher asks. */
  let tail: { readonly from: number; readonly to: number; readonly events: ReadonlyArray<EventRow> } | undefined
  let written = 0
  let read = -1

  const restart = (journal: EventReads) => Effect.map(journal.latestSeq, head => ({ from: head, to: head, events: [] }))

  const extended = (journal: EventReads) =>
    Effect.gen(function* () {
      if (tail === undefined) return yield* restart(journal)
      const rows = yield* journal.events({ after: tail.to, limit: catchUpLimit })
      const last = rows.at(-1)
      if (last === undefined) return tail
      // Nobody watched for a while: start again at the head instead of reading everything that passed.
      if (rows.length === catchUpLimit) return yield* restart(journal)
      const events = [...tail.events, ...rows]
      const dropped = events.at(-kept - 1)

      return { from: dropped?.seq ?? tail.from, to: last.seq, events: events.slice(-kept) }
    })

  const latest = (journal: EventReads) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        if (tail !== undefined && read === written) return tail
        // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: an event written during the read makes the next watcher look again
        const upTo = written
        const next = yield* extended(journal)
        tail = next
        read = upTo

        return next
      }),
    )

  return {
    /** The journal may hold events the tail has not read: this process wrote one, or another may have. */
    moved: Effect.sync(() => {
      written++
    }),

    read: (journal: EventReads, filter: EventFilter & { readonly after: number; readonly limit: number }) =>
      Effect.gen(function* () {
        const { runId, threadId, after, limit } = filter
        const { from, to, events } = yield* latest(journal)
        const namedRunOrThread = runId !== undefined || threadId !== undefined
        const page = (raw: ReadonlyArray<EventRow>): EventPage => {
          const rows = namedRunOrThread ? raw : raw.filter(row => row.hidden !== 1)
          return {
            rows,
            next: raw.length === limit ? (raw.at(-1)?.seq ?? after) : Math.max(after, to, raw.at(-1)?.seq ?? after),
          }
        }
        // Which runs are a thread's is in the database, so only a read that would find nothing is saved.
        if (threadId !== undefined && runId === undefined) return page(to <= after ? [] : yield* journal.threadEvents({ threadId, after, upto: to, limit }))
        if (after < from) return page(yield* journal.events({ runId, after, limit }))

        const matching = events.filter(
          event => event.seq > after && (runId === undefined || event.run_id === runId) && (namedRunOrThread || event.hidden !== 1),
        )
        return page(matching.slice(0, limit))
      }),
  }
}

export type EventTail = ReturnType<typeof makeEventTail>
