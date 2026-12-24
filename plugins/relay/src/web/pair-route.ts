import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { PageRoutes } from '@notrecode/web-plugin/page-route'
import { Effect, Option } from 'effect'

/**
 * `#<pairing link>`: the page a phone opens from `notre pair`; `#<thread link>` (M58): the page a phone with no invitation
 * opens to ask for one thread. The links and the relay client load only when the page has a fragment; a fragment that is
 * neither (a login link's `#login=`) leaves the page to the next route.
 */
export default PageRoutes.detached({
  id: 'pair',
  open: input =>
    input.address.hash.length > 1
      ? Effect.orDie(loadChunk(() => import('./pairing.ts'))).pipe(
          Effect.flatMap(({ Pairing }) =>
            Option.match(Pairing.linkOf(input.address.hash), {
              onNone: () =>
                Option.match(Pairing.threadLinkOf(input.address.hash), {
                  onNone: () => Effect.succeed(false),
                  onSome: link =>
                    Effect.orDie(loadChunk(() => import('./ask-page.ts'))).pipe(
                      Effect.map(page => page.mountAsk(link, input.container)),
                      Effect.as(true),
                    ),
                }),
              onSome: link =>
                Effect.orDie(loadChunk(() => import('./pair-page.ts'))).pipe(
                  Effect.map(page => page.mountPairing(link, input.container)),
                  Effect.as(true),
                ),
            }),
          ),
        )
      : Effect.succeed(false),
})
