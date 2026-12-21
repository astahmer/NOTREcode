import type { Disconnected, ProtocolError, TransportClient, Unauthenticated } from '@notrecode/transport/client'
import { Effect, Layer, Option } from 'effect'
import { KernelClient } from './kernel-client.ts'

/**
 * The page's connection through the relay, with the credentials this browser paired with. The installation refusing them
 * (the device revoked, its invitation revoked or expired, its lifetime over) used to die with nothing drawn: a blank tab.
 * Now a refused first dial draws the page for the refusal's reason (`refused`: let go, or still waiting to be let in),
 * and a refusal while the page is open (the transport asks `renewToken` after a reconnect is refused) reloads onto that
 * same first dial: a relay device has no other credential to offer, so the reload is how the open page learns it too. A relay that cannot be reached is not
 * a refusal and keeps failing as before.
 *
 * M71 (D168): a welcomed device may still have lost the thread the page opens on, since one phone reaches several and
 * loses them one by one. `opened` runs once on the connected client before the shell mounts, so the relay plugin can draw
 * that thread's own page instead (it never returns then) rather than the shell printing the raw refusal in every panel.
 */
export const relayKernel = (options: {
  readonly kernel: (renewToken: Effect.Effect<Option.Option<string>>) => Layer.Layer<KernelClient, Disconnected | Unauthenticated | ProtocolError>
  readonly refused: (reason: string) => Effect.Effect<never>
  readonly reload: Effect.Effect<void>
  /** Runs once the first dial is welcomed, before the shell mounts; a page it draws instead never returns. */
  readonly opened?: (client: TransportClient) => Effect.Effect<void>
}): Layer.Layer<KernelClient> => {
  const connected = Layer.catchTag(options.kernel(Effect.as(options.reload, Option.none())), 'Unauthenticated', refusal =>
    Layer.effect(KernelClient, options.refused(refusal.reason)),
  ).pipe(Layer.orDie)
  const opened = options.opened
  if (opened === undefined) return connected
  return Layer.effect(
    KernelClient,
    Effect.gen(function* () {
      const client = yield* KernelClient
      yield* opened(client)

      return client
    }),
  ).pipe(Layer.provide(connected))
}
