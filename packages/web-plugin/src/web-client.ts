import type { TransportClient } from '@notrecode/transport/client'
import type { Effect, Option, Scope } from 'effect'

/**
 * A plugin's part of the page's one connection: a `./web-client/<name>` export whose default builds it, listed in the
 * page's generated `web-clients.gen.ts` and built before the page connects. `wrap` takes the connected client and returns
 * the one the page reads through; `forget` empties what the part keeps on the device once the server refuses the token.
 * A part this browser cannot run builds to none.
 */
interface WebClientPart {
  readonly wrap: (client: TransportClient) => Effect.Effect<TransportClient, never, Scope.Scope>
  readonly forget: Effect.Effect<void>
}

export type WebClientModule = Effect.Effect<Option.Option<WebClientPart>, never, Scope.Scope>
