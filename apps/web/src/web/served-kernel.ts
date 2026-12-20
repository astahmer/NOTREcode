import type { Disconnected, ProtocolError, Unauthenticated } from '@notrecode/transport/client'
import { Duration, Effect, Layer, Schedule } from 'effect'
import type { KernelClient } from './kernel-client.ts'

const untilServed = Schedule.min([Schedule.exponential(Duration.millis(100)), Schedule.spaced(Duration.seconds(5))])

/**
 * The served page's connection. A first dial that finds no server (the page loaded while `notre serve` was down, usually
 * as the service worker's offline copy) dials again until the server answers, then reloads: the fresh load brings the
 * page the server serves now, its build included, and the offline notice the copy drew goes with it (owner 2026-12-20:
 * the tab stayed on "notrecode is offline" after `notre serve` came back). A refused connection is the sign-in route's
 * to answer (`refused`), on the first dial or once the server is back.
 */
export const servedKernel = (options: {
  readonly kernel: Layer.Layer<KernelClient, Disconnected | Unauthenticated | ProtocolError>
  readonly refused: (() => void) | undefined
  readonly reload: Effect.Effect<void>
  readonly redial?: Schedule.Schedule<unknown>
}): Layer.Layer<KernelClient> => {
  const reloadOnceServed: Effect.Effect<Layer.Layer<KernelClient>, Disconnected | Unauthenticated | ProtocolError> = Effect.scoped(
    Layer.build(options.kernel),
  ).pipe(
    Effect.retry({ schedule: options.redial ?? untilServed, while: error => error._tag === 'Disconnected' }),
    Effect.andThen(options.reload),
    Effect.andThen(Effect.never),
  )
  return Layer.catchTag(options.kernel, 'Disconnected', () => Layer.unwrap(reloadOnceServed)).pipe(
    Layer.tapError(() => Effect.sync(() => options.refused?.())),
    Layer.orDie,
  )
}
