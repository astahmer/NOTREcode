import 'yumcss:css'
import './base.css'
import * as BrowserSocket from '@effect/platform-browser/BrowserSocket'
import { chunkTries } from '@notrecode/transport/chunk-tries'
import { wasCutOff } from '@notrecode/transport/cut-off'
import type { PageRoute, ServedShellOptions } from '@notrecode/web-plugin/page-route'
import { Effect, Layer, Option } from 'effect'
import { BuildSkew } from './build-skew.ts'
import { ReloadMoment } from './reload-moment.ts'
import { type KernelClient, kernelClientLayer } from './kernel-client.ts'
import { artifactBaseOf, connectionOf } from './connection-choice.ts'
import { registerServiceWorker } from './install.ts'
import { relayKernel } from './relay-kernel.ts'
import { servedKernel } from './served-kernel.ts'
import { pageRoutes } from './page-routes.gen.ts'
import { PageMount } from './shell/page-mount.ts'
import { PageTheme } from '@notrecode/web-plugin/theme'
import { remoteView, viewer } from '@notrecode/web-plugin/viewer'
import { ListKeys } from '@notrecode/web-plugin/list-keys'
import { RowFold } from '@notrecode/web-plugin/row-fold'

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
RowFold.watch(document)
// The person's input is counted from the first frame, so a reload nobody asked for (`reload-moment.ts`, a served page's
// sign-in or strict boot) holds off their real last keystroke rather than a pause it has to guess.
ReloadMoment.followInput()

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

/** Loads the page again on the server's build, the open thread's reading place kept. */
const reloadPage = Effect.sync(() => {
  ReloadMoment.saveBeforeReload()
  globalThis.location.reload()
})

/** Through the relay with this browser's device credentials; a refused device reads that its access ended (`relay-kernel.ts`). */
const relayConnection = async () => {
  const { Pairing } = await Effect.runPromise(chunkTries(() => import('@notrecode/relay/pairing')))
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
      reload: reloadPage,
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
      reload: reloadPage,
    }),
    options.connected,
  )

const signInRoutes = pageRoutes.flatMap((route: PageRoute) => (route._tag === 'SignIn' ? [route] : []))
const detachedRoutes = pageRoutes.flatMap((route: PageRoute) => (route._tag === 'Detached' ? [route] : []))

/** The served page enters through the sign-in route; a build without one says which plugin it lacks. */
const servedConnection = () => {
  const signIn = signInRoutes[0]
  if (signIn === undefined)
    throw new Error('this build has no sign-in page: build the web app with the web-auth plugin (`node --run regen`, then `notre-update`), then reload.')
  return Effect.runPromise(signIn.enter({ container, mountShell: mountServedShell }))
}

const pageAddress = () => ({ search: globalThis.location.search, hash: globalThis.location.hash })

/**
 * Code the start needs did not arrive: `theme-boot.js`, which needs nothing more from the server, says so and starts the
 * page again once the server answers. Without it, one plain line.
 */
const startCut = (error: unknown): void => {
  const untaken = globalThis.dispatchEvent(new CustomEvent('notrecode:start-cut', { cancelable: true, detail: String(error) }))
  if (untaken) container.textContent = `This page could not start: ${String(error)}. Reload it once the server is back.`
}

/**
 * A blank tab is the worst failure mode: what a boot throws becomes a readable screen with the next step (over plain HTTP,
 * that step is an HTTPS origin or an SSH tunnel: there is no `crypto.subtle` on this one). The screen's wording is a chunk
 * of its own, fetched by a page that failed to boot and never by one that boots.
 */
const bootFailed = async (error: unknown): Promise<void> => {
  if (wasCutOff(error)) return startCut(error)
  const screen = await Effect.runPromise(Effect.option(chunkTries(() => import('./boot-failure.ts'))))
  if (Option.isNone(screen)) return startCut(error)
  const { bootFailureView, showBootFailure } = screen.value
  showBootFailure(container, bootFailureView({ error, secureContext: globalThis.isSecureContext, origin: globalThis.location.origin }))
}

/** The page on its connection, for the page's lifetime: a connected route's page when one takes it (`?setup`), else the shell. */
const mountShell = (kernel: Layer.Layer<KernelClient>, connected: Effect.Effect<void, never, KernelClient> = Effect.void) =>
  void Effect.runFork(
    PageMount.open({ container, address: pageAddress(), kernel, connected }).pipe(
      Effect.andThen(Effect.never),
      Effect.scoped,
      Effect.catchDefect(error => Effect.promise(() => bootFailed(error))),
    ),
  )

const start = async () => {
  if (served) return servedConnection()
  const address = pageAddress()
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
void start().catch(bootFailed)
