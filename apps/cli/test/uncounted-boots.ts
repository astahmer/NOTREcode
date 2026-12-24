import { bootScope } from '@notrecode/runtime/boot-scope'
import { Effect } from 'effect'

/**
 * Runs `work` with boots as narrow as the test file's, whose calls nobody watches: they neither fail the file for a plugin
 * its boots left out nor end up in its record.
 */
export const uncounted = <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const { choose } = bootScope
      if (choose !== undefined) bootScope.choose = request => Effect.map(choose(request), scope => (scope === undefined ? undefined : { ...scope, watch: {} }))

      return choose
    }),
    () => work,
    choose =>
      Effect.sync(() => {
        bootScope.choose = choose
      }),
  )
