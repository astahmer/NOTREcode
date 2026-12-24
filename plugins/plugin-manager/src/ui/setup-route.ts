import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { PageRoutes } from '@notrecode/web-plugin/page-route'
import { Effect } from 'effect'

/**
 * `?setup`: the first run takes the page instead of the shell, on the page's connection. The page and its onboarding
 * views load only when the address asks for it (`setup-address.ts` owns the parameter past this check, which loads with
 * the entry); the page then lasts as long as the tab.
 */
export default PageRoutes.connected({
  id: 'setup',
  open: input =>
    new URLSearchParams(input.address.search).has('setup')
      ? Effect.orDie(loadChunk(() => import('./setup-page.ts'))).pipe(
          Effect.flatMap(page => Effect.forkDetach(page.mountSetupPage({ container: input.container, resources: input.resources }))),
          Effect.as(true),
        )
      : Effect.succeed(false),
})
