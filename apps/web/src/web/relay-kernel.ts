import type { Disconnected, ProtocolError, Unauthenticated } from '@notrecode/transport/client'
import { Effect, Layer, Option } from 'effect'
import { KernelClient } from './kernel-client.ts'

/**
 * The page's connection through the relay, with the credentials this browser paired with. The installation refusing them
 * (the device revoked, its invitation revoked or expired, its lifetime over) used to die with nothing drawn: a blank tab.
 * Now a refused first dial draws the page for the refusal's reason (`refused`: let go, or still waiting to be let in),
 * and a refusal while the page is open (the transport asks `renewToken` after a reconnect is refused) reloads onto that
 * same first dial: a relay device has no other credential to offer, so the reload is how the open page learns it too. A relay that cannot be reached is not
 * a refusal and keeps failing as before.
 */
export const relayKernel = (options: {
  readonly kernel: (renewToken: Effect.Effect<Option.Option<string>>) => Layer.Layer<KernelClient, Disconnected | Unauthenticated | ProtocolError>
  readonly refused: (reason: string) => Effect.Effect<never>
  readonly reload: Effect.Effect<void>
}): Layer.Layer<KernelClient> =>
  Layer.catchTag(options.kernel(Effect.as(options.reload, Option.none())), 'Unauthenticated', refusal =>
    Layer.effect(KernelClient, options.refused(refusal.reason)),
  ).pipe(Layer.orDie)
