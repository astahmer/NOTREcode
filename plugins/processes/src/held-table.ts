import { Clock, Duration, Effect, Semaphore } from 'effect'
import type { Process } from './contracts.ts'
import { readAnyway } from './table-mark.ts'

/**
 * The supervisor's table, kept until its mark moves. The supervisor writes the mark before it answers a start or a stop,
 * and the mark is read before the table, so a change is in the next answer. Like `tableReads`, the table is read anyway
 * once the cached copy is old, and each time while there is no mark. Reads that come together share one.
 */
export const heldTable = <E, R, R2>(options: {
  readonly mark: Effect.Effect<string | undefined, never, R>
  readonly table: Effect.Effect<ReadonlyArray<Process>, E, R2>
}): Effect.Effect<ReadonlyArray<Process>, E, R | R2> => {
  const one = Semaphore.makeUnsafe(1)
  let held: { readonly mark: string; readonly at: number; readonly table: ReadonlyArray<Process> } | undefined

  return one.withPermit(
    Effect.gen(function* () {
      const raw = yield* options.mark
      const mark = raw === '' ? undefined : raw
      const at = yield* Clock.currentTimeMillis
      if (held !== undefined && held.mark === mark && at >= held.at && at - held.at < Duration.toMillis(readAnyway)) return held.table
      const table = yield* options.table
      held = mark === undefined ? undefined : { mark, at, table }

      return table
    }),
  )
}
