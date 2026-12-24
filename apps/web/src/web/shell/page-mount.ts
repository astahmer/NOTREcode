import { chunkTries } from '@notrecode/transport/chunk-tries'
import { pageCode } from '@notrecode/web-plugin/page-part'
import { BrowserHost } from '@effect/ui/html'
import type { PageRoute } from '@notrecode/web-plugin/page-route'
import type { PageThemeHost } from '@notrecode/web-plugin/page-theme'
import { learnInstallation, viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Fiber, Layer, Option, type Scope, Stream } from 'effect'
import { islandDevtools } from '../effect-ui/island.ts'
import { KernelClient } from '../kernel-client.ts'
import { pageRoutes } from '../page-routes.gen.ts'
import { loadShellActions } from '../views/palette.ts'
import { layoutStoreLayer } from './layout-store.ts'
import { pageRegistry } from './page-registry.ts'
import { makePluginContributions } from './plugin-contributions.ts'
import { retriedPluginUi } from './plugin-ui-retry.ts'
import { makeShellRoot } from './root.ts'
import { stoppedPage } from './stopped-page.ts'
import { TabMenu } from './tab-menu.ts'
import { ThemePart } from './theme-part.ts'

type PageAddress = Parameters<Extract<PageRoute, { readonly _tag: 'Connected' }>['open']>[0]['address']

type PageResources = Layer.Layer<KernelClient | PageThemeHost>

/**
 * What the plugins contribute to the page, for a connected page that draws no shell: `?setup` draws the folder picker and
 * the account form other plugins fill its slots with. Read on the route's own connection, again with every generation.
 */
const contributed = Layer.effectDiscard(
  KernelClient.use(client =>
    client.generations.pipe(
      Stream.runForEach(generation => Effect.ignore(retriedPluginUi(makePluginContributions(pageRegistry)(generation)))),
      Effect.ignore,
      Effect.forkScoped,
    ),
  ),
)

const connectedRoutes = pageRoutes.flatMap((route: PageRoute) => (route._tag === 'Connected' ? [route] : []))

/**
 * The page once it has a connection: what `entry.ts` mounts for the page's lifetime, and what a test mounts in its own
 * process (`test/fixtures/live-app.ts`), so both draw the shell the same way.
 */
export class PageMount {
  /**
   * Mounts the page into `container` and ends once it is mounted; the page lives as long as the caller's Scope. A plugin's
   * connected page (`?setup`) takes the page instead of the shell. `connected` runs beside the shell once its connection
   * is welcomed (the served page checks its kept session there).
   */
  static readonly open = (options: {
    readonly container: HTMLElement
    /** The page's address when it mounts, for the plugin page it may name; only the caller reads the address bar. */
    readonly address: PageAddress
    readonly kernel: Layer.Layer<KernelClient>
    readonly connected: Effect.Effect<void, never, KernelClient>
  }): Effect.Effect<void, never, Scope.Scope> =>
    Effect.gen(function* () {
      const resources = Layer.provideMerge(ThemePart.hostLayer, options.kernel)
      // The page's views of the plugins a thread panel may not name (`shell/page-views.ts`) are a chunk of their own, fetched
      // here and landed before the shell draws: a detached page (`?gallery`, a pairing link) never mounts it.
      const views = yield* Effect.orDie(chunkTries(() => import('./page-views.ts')))
      views.providePageViews()
      // The Settings part loads beside the connection, so it adds no round trip before connecting; only the mount waits.
      const settingsPart = yield* Effect.forkChild(views.SettingsPartLoad.effect(), { startImmediately: true })
      if (yield* PageMount.#taken({ container: options.container, address: options.address, resources })) return
      yield* Fiber.join(settingsPart)
      yield* PageMount.#shell({ ...options, resources })
    })

  /** The first connected route that takes the page, on its connection and the host's services; none leaves it to the shell. */
  static readonly #taken = Effect.fn('page route open')(function* (options: {
    readonly container: HTMLElement
    readonly address: PageAddress
    readonly resources: PageResources
  }) {
    const resources = Layer.provideMerge(contributed, options.resources)
    for (const route of connectedRoutes) if (yield* route.open({ container: options.container, address: options.address, resources })) return true

    return false
  })

  /**
   * The shell root (`shell/root.ts`) on the page's registry: its Commands get the connection and the layout store, and the
   * WebMCP glue (`@notrecode/webmcp/web/page-agent` over `page-agent-host.ts`) is a chunk of its own, fetched only once
   * that plugin is on.
   */
  static readonly #shell = (options: {
    readonly container: HTMLElement
    readonly resources: PageResources
    readonly connected: Effect.Effect<void, never, KernelClient>
  }): Effect.Effect<void, never, Scope.Scope> =>
    Effect.gen(function* () {
      // A thread's ⋯ opens its menu at the first press: start the menu's lazy chunk without waiting for that press.
      TabMenu.preload()
      const { ShellRoot } = makeShellRoot({
        registry: pageRegistry,
        loadShellActions,
        pageAgent: agent =>
          Stream.unwrap(
            pageCode(() => Promise.all([import('../page-agent-host.ts'), import('@notrecode/webmcp/web/page-agent')])).pipe(
              Effect.map(([host, glue]) => glue.pageAgent(host.pageAgentHost({ ...agent, registry: pageRegistry }))),
            ),
          ),
      })
      const devtools = yield* islandDevtools()
      // Built once in the page's scope: a layer provided to the mount alone would close the connection once mounted.
      const context = yield* Layer.build(Layer.merge(Layer.provideMerge(layoutStoreLayer, options.resources), devtools))
      yield* Effect.gen(function* () {
        // The page's own identity, from the one connection the shell shares, before the shell draws with it. Its
        // installation's did follows beside the shell (one read, no wait to draw): the thread list reads our person on a
        // peer's row by it.
        const client = yield* KernelClient
        viewer.participant = Option.some(client.participant.id)
        yield* Effect.forkScoped(learnInstallation)
        yield* Effect.forkScoped(options.connected)
        yield* BrowserHost.mountEffect(ShellRoot, {}, options.container, { fallback: stoppedPage })
      }).pipe(Effect.provide(context))
    })
}
