import type { LiveApp } from '@notrecode/web-testing/live'
import { ListKeys } from '@notrecode/web-plugin/list-keys'
import { PageTheme } from '@notrecode/web-plugin/theme'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Exit, Layer, Option, Scope } from 'effect'
import { Socket } from 'effect/socket'
import { artifactBaseOf } from '../../src/web/connection-choice.ts'
import { kernelClientLayer } from '../../src/web/kernel-client.ts'
import { PageMount } from '../../src/web/shell/page-mount.ts'

ListKeys.watch(document)

/** What `entry.ts` mounts once it is connected. The page's modules read the document as they load, so this one loads after it exists. */
export const mountPage: LiveApp<never>['mount'] = async ({ container, server, token, connect }) => {
  viewer.served = false
  viewer.remote = false
  viewer.participant = Option.none()
  viewer.installation = Option.none()
  viewer.artifactBase = artifactBaseOf({ served: false, search: globalThis.location.search, ws: server.wsUrl, token })
  PageTheme.apply(PageTheme.stored())
  const sockets = Layer.succeed(Socket.WebSocketConstructor, (url, protocols) =>
    connect(url, typeof protocols === 'string' ? [protocols] : Array.isArray(protocols) ? protocols : []),
  )
  const scope = Effect.runSync(Scope.make())
  const kernel = kernelClientLayer({ url: server.wsUrl, token }).pipe(Layer.provide(sockets), Layer.orDie)
  // The address is loaded once the page is drawn; its connection and its panels follow, as after a browser's `load`.
  PageMount.open({ container, address: { search: globalThis.location.search, hash: globalThis.location.hash }, kernel, connected: Effect.void }).pipe(
    Scope.provide(scope),
    Effect.exit,
    Effect.flatMap(exit =>
      Effect.sync(() => {
        if (Exit.isFailure(exit) && !Exit.hasInterrupts(exit)) globalThis.console.error('the page did not mount', exit.cause)
      }),
    ),
    Effect.forkIn(scope, { startImmediately: true }),
    Effect.runSync,
  )

  return () => Effect.runPromise(Scope.close(scope, Exit.void))
}
