import { layerNode } from '@notrecode/host'
import { Effect } from 'effect'

/**
 * Stops the scratch home's processes supervisor when the scope closes. Reading the Processes rail count (6b972c174) lists
 * the home's processes, and that list starts a detached supervisor that outlives the server and keeps writing under
 * `processes/` while the scratch directory is removed (ENOTEMPTY). Register it after the scratch directory and before
 * the server that uses the home, so it runs once that server is stopped (a live one would restart the supervisor) and
 * before the removal. The shutdown answers once the supervisor exited and released its registration and lock.
 * It asks through the supervisor's own client, not `notre processes shutdown`: that starts a whole CLI for one request.
 */
export const stopSupervisorOnClose = Effect.fn('scratch supervisor stop')(function* (options: { readonly home: string }) {
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => import('@notrecode/processes/supervisor/client')).pipe(
      Effect.flatMap(({ makeSupervisorClient }) => makeSupervisorClient({ home: options.home })),
      Effect.flatMap(client => client.shutdown()),
      Effect.withSpan('scratch supervisor shutdown'),
      Effect.provide(layerNode),
      Effect.orDie,
    ),
  )
})
