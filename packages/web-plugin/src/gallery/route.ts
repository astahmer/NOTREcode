import { loadChunk } from '../chunk-load.ts'
import { Effect } from 'effect'
import { PageRoutes } from '../page-route.ts'

/** `?gallery`: the primitives gallery instead of the app, with no connection. */
export default PageRoutes.detached({
  id: 'gallery',
  open: input =>
    new URLSearchParams(input.address.search).has('gallery')
      ? Effect.orDie(loadChunk(() => import('./gallery-page.ts'))).pipe(
          Effect.map(page => page.mountGallery(input.container)),
          Effect.as(true),
        )
      : Effect.succeed(false),
})
