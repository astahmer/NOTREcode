import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { PageRoutes } from '@notrecode/web-plugin/page-route'
import { Effect } from 'effect'

/**
 * `?replay=<url>` loads a served `.notrereplay`, a bare `?replay` asks for one. The page needs no connection: it draws the
 * real thread view over the recorded answers, so the player loads only when the address asks for it.
 */
export default PageRoutes.detached({
  id: 'replay',
  open: input =>
    new URLSearchParams(input.address.search).has('replay')
      ? Effect.orDie(loadChunk(() => import('./page.ts'))).pipe(
          Effect.flatMap(page => page.mountReplayPage({ container: input.container, search: input.address.search })),
          Effect.as(true),
        )
      : Effect.succeed(false),
})
