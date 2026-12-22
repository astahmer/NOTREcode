import 'yumcss:css'
import './base.css'
import * as BrowserSocket from '@effect/platform-browser/BrowserSocket'
import { BrowserHost } from '@effect/ui/html'
import type { LayoutStore } from '@notrecode/docklayout'
import type { PageRoute, ServedShellOptions } from '@notrecode/web-plugin/page-route'
import type { PageThemeHost } from '@notrecode/web-plugin/page-theme'
import { type Context, Effect, Fiber, Layer, Option, type Scope, Stream } from 'effect'
import { BuildSkew } from './build-skew.ts'
import { ReloadMoment } from './reload-moment.ts'
import { islandDevtools } from './effect-ui/island.ts'
import { KernelClient, kernelClientLayer } from './kernel-client.ts'
import { artifactBaseOf, connectionOf } from './connection-choice.ts'
import { registerServiceWorker } from './install.ts'
import { relayKernel } from './relay-kernel.ts'
import { servedKernel } from './served-kernel.ts'
import { pageRoutes } from './page-routes.gen.ts'
import { layoutStoreLayer } from './shell/layout-store.ts'
import { pageRegistry } from './shell/page-registry.ts'
import { makeShellRoot } from './shell/root.ts'
import { TabMenu } from './shell/tab-menu.ts'
import { ThemePart } from './shell/theme-part.ts'
import { PageTheme } from '@notrecode/web-plugin/theme'
import { loadShellActions } from './views/palette.ts'
import { learnInstallation, remoteView, viewer } from '@notrecode/web-plugin/viewer'
import { ListKeys } from '@notrecode/web-plugin/list-keys'

const meta = (name: string): string => document.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? ''

/** The server serves its own build: no Vite meta tags, one login link, and the page connects to its own origin. */
const served = meta('notrecode-served') === '1'
viewer.served = served
// The served page's own origin says which machine is reading it: the login link names 127.0.0.1, a LAN or tailnet bind
// is another machine's browser, and the first-run card is only ever the host's own setup.
viewer.remote = remoteView({ served, hostname: globalThis.location.hostname })

// The theme this browser painted last, before the first frame; the installation's `web.theme` follows once connected.
PageTheme.apply(PageTheme.stored())

const container = document.getElementById('app')
if (container === null) throw new Error('the page has no #app element; restore index.html.')
// One delegated keyboard listener gives every `[data-list]` / `[data-list-row]` list its roving focus.
ListKeys.watch(document)

/**
 * The ways in: the server's own build enters through the plugins' sign-in route (`PageRoute` `SignIn`: a login link, a
 * kept or the local session); a plugin's detached page (`?gallery`, `?replay`, a pairing link) takes the page before any
 * connection; `?relay=1`, or a page served without a transport of its own, connects through the relay with the
 * credentials this browser paired with; otherwise the address the page was given. Once connected, a plugin's connected
 * page (`?setup`) takes the page instead of the shell. Each route loads its page only when it opens.
 */
const declarations = () => ({ served, search: globalThis.location.search, ws: meta('notrecode-ws'), token: meta('notrecode-token') })
const connection = () => connectionOf(declarations())
// Pictures and videos a thread shows are fetched over HTTP from the server that stores them, never inlined as data.
viewer.artifactBase = artifactBaseOf(declarations())

/** Through the relay with this browser's device credentials; a refused device reads that its access ended (`relay-kernel.ts`). */
const relayConnection = async () => {
  const { Pairing } = await import('@notrecode/relay/pairing')
  const pageThread = new URLSearchParams(globalThis.location.search).get('thread') ?? undefined
  return Option.map(Pairing.transport(), relay =>
    relayKernel({
      kernel: renewToken =>
        kernelClientLayer({ url: relay.url, token: relay.token, renewToken }).pipe(
          Layer.provide(relay.socket),
          Layer.provide(BrowserSocket.layerWebSocketConstructor),
        ),
      // A guest phone opens on one of its threads (`?relay=1&thread=<id>`), which picks the guest's wording.
      refused: reason => Pairing.showRefused({ container, thread: pageThread, reason }),
      reload: Effect.sync(() => globalThis.location.reload()),
      // M71: a phone still let in may have lost this thread while it reaches others; that thread's page shows instead.
      opened: client => Pairing.openedOn({ container, thread: pageThread, client }),
    }),
  )
}

const devConnection = () => {
  const url = meta('notrecode-ws')
  const token = meta('notrecode-token')
  if (url === '' || token === '')
    throw new Error(
      'this browser is not paired and the page has no notrecode-ws/notrecode-token meta tags: open a pairing link from `notre pair`, or run the dev server with `pnpm run dev`.',
    )
  return kernelClientLayer({ url, token }).pipe(Layer.provide(BrowserSocket.layerWebSocketConstructor), Layer.orDie)
}

/** The app's connection is the page's own origin, over the WebSocket scheme. */
const wsOrigin = globalThis.location.origin.replace(/^http/, 'ws')

/** The shell on this origin with the credential the sign-in route holds (`served-kernel.ts`: a server that is down, a refusal). */
const mountServedShell = (options: ServedShellOptions) =>
  mountShell(
    servedKernel({
      kernel: kernelClientLayer(
        options.renewToken === undefined ? { url: wsOrigin, token: options.token } : { url: wsOrigin, token: options.token, renewToken: options.renewToken },
      ).pipe(Layer.provide(BrowserSocket.layerWebSocketConstructor)),
      refused: options.refused,
      reload: Effect.sync(() => {
        ReloadMoment.saveBeforeReload()
        globalThis.location.reload()
      }),
    }),
    options.connected,
  )

const signInRoutes = pageRoutes.flatMap((route: PageRoute) => (route._tag === 'SignIn' ? [route] : []))
const detachedRoutes = pageRoutes.flatMap((route: PageRoute) => (route._tag === 'Detached' ? [route] : []))
const connectedRoutes = pageRoutes.flatMap((route: PageRoute) => (route._tag === 'Connected' ? [route] : []))

/** The first connected route that takes the page, on its connection and the host's services; none leaves it to the shell. */
const openConnected = Effect.fn('page route open')(function* (resources: Layer.Layer<KernelClient | PageThemeHost>) {
  const address = { search: globalThis.location.search, hash: globalThis.location.hash }
  for (const route of connectedRoutes) if (yield* route.open({ container, address, resources })) return true

  return false
})

/** The served page enters through the sign-in route; a build without one says which plugin it lacks. */
const servedConnection = () => {
  const signIn = signInRoutes[0]
  if (signIn === undefined)
    throw new Error('this build has no sign-in page: build the web app with the web-auth plugin (`node --run regen`, then `notre-update`), then reload.')
  return Effect.runPromise(signIn.enter({ container, mountShell: mountServedShell }))
}

/** The page on its connection: a connected route's page when one takes it (`?setup`), else the shell. */
const mountShell = (kernel: Layer.Layer<KernelClient>, connected: Effect.Effect<void, never, KernelClient> = Effect.void) => {
  const resources = Layer.provideMerge(ThemePart.hostLayer, kernel)
  // The page's views of the plugins a thread panel may not name (`shell/page-views.ts`) are a chunk of their own, fetched
  // here and landed before the shell draws: a detached page (`?gallery`, a pairing link) never mounts it.
  Effect.runFork(
    Effect.promise(() => import('./shell/page-views.ts')).pipe(
      Effect.tap(module => Effect.sync(() => module.providePageViews())),
      Effect.flatMap(module =>
        Effect.gen(function* () {
          // The Settings part loads beside the connection, so it adds no round trip before connecting; only the mount waits.
          const settingsPart = yield* Effect.forkChild(module.SettingsPartLoad.effect(), { startImmediately: true })
          const taken = yield* openConnected(resources)
          if (taken) return
          yield* Fiber.join(settingsPart)
          yield* Effect.sync(() => mountShellRoot(resources, connected))
        }),
      ),
    ),
  )
}

/**
 * The shell root (`shell/root.ts`) on the page's registry, for the page's lifetime: its Commands get the connection and
 * the layout store, and the WebMCP glue (`@notrecode/webmcp/web/page-agent` over `page-agent-host.ts`) is a chunk of its
 * own, fetched only once that plugin is on.
 * `connected` runs beside the shell once its connection is welcomed (the served page checks its kept session there).
 */
const mountShellRoot = (resources: Layer.Layer<KernelClient | PageThemeHost>, connected: Effect.Effect<void, never, KernelClient>) => {
  // A thread's ⋯ opens its menu at the first press: start the menu's lazy chunk without waiting for that press.
  TabMenu.preload()
  const { ShellRoot } = makeShellRoot({
    registry: pageRegistry,
    loadShellActions,
    pageAgent: options =>
      Stream.unwrap(
        Effect.promise(() => Promise.all([import('./page-agent-host.ts'), import('@notrecode/webmcp/web/page-agent')])).pipe(
          Effect.map(([host, glue]) => glue.pageAgent(host.pageAgentHost({ ...options, registry: pageRegistry }))),
        ),
      ),
  })
  // Built once in the page's scope: a layer provided to the mount alone would close the connection once mounted.
  const services = (devtools: Layer.Layer<never>) => Layer.build(Layer.merge(Layer.provideMerge(layoutStoreLayer, resources), devtools))
  // The page's own identity, from the one connection the shell shares, before the shell draws with it. Its installation's
  // did follows beside the shell (one read, no wait to draw): the thread list reads our person on a peer's row by it.
  const adoptViewer = Effect.flatMap(KernelClient, client => Effect.sync(() => void (viewer.participant = Option.some(client.participant.id))))
  // Some children infer their requirements as `any`; the root needs the connection and the layout store, given here.
  const mounted = (context: Context.Context<KernelClient | PageThemeHost | LayoutStore>): Effect.Effect<unknown, never, Scope.Scope> =>
    BrowserHost.mountEffect(ShellRoot, {}, container).pipe(Effect.provide(context))
  Effect.runFork(
    Effect.scoped(
      islandDevtools().pipe(
        Effect.flatMap(services),
        Effect.flatMap(context =>
          adoptViewer.pipe(
            Effect.andThen(Effect.forkScoped(learnInstallation)),
            Effect.andThen(Effect.forkScoped(connected)),
            Effect.provide(context),
            Effect.andThen(mounted(context)),
            Effect.andThen(Effect.never),
          ),
        ),
      ),
    ),
  )
}

const start = async () => {
  if (served) return servedConnection()
  const address = { search: globalThis.location.search, hash: globalThis.location.hash }
  for (const route of detachedRoutes) if (await Effect.runPromise(route.open({ container, address }))) return
  const relay = connection() === 'relay' ? await relayConnection() : Option.none()
  const resources = Option.getOrElse(relay, devConnection)
  mountShell(resources)
}

registerServiceWorker()
// A lazy chunk a newer build removed: reload onto that build instead of a view that cannot load.
BuildSkew.watchPreloadErrors()
/** From boot, so text typed before a newer build arrives still holds its reload back. */
ReloadMoment.followInput()
// A blank tab is the worst failure mode: anything `start` throws becomes a readable screen with the next step
// (over plain HTTP, that step is an HTTPS origin or an SSH tunnel: there is no `crypto.subtle` on this one). The screen's
// wording is a chunk of its own, fetched by a page that failed to boot and never by one that boots.
void start().catch(async error => {
  const { bootFailureView, showBootFailure } = await import('./boot-failure.ts')
  showBootFailure(container, bootFailureView({ error, secureContext: globalThis.isSecureContext, origin: globalThis.location.origin }))
})
