import 'yumcss:css'
import './base.css'
import * as BrowserSocket from '@effect/platform-browser/BrowserSocket'
import { BrowserHost } from '@effect/ui/html'
import type { LayoutStore } from '@maocode/docklayout'
import type { TransportClient } from '@maocode/transport/client'
import { type Context, Effect, Layer, Option, type Scope, Stream } from 'effect'
import { BuildSkew } from './build-skew.ts'
import { islandDevtools } from './effect-ui/island.ts'
import { KernelClient, kernelClientLayer } from './kernel-client.ts'
import { artifactBaseOf, connectionOf } from './connection-choice.ts'
import { registerServiceWorker } from './install.ts'
import { layoutStoreLayer } from './shell/layout-store.ts'
import { pageRegistry } from './shell/page-registry.ts'
import { makeShellRoot } from './shell/root.ts'
import { PageTheme } from './theme.ts'
import { BootFlags } from './url-state.ts'
import { loadShellActions } from './views/palette.ts'
import { remoteView, viewer } from '@maocode/web-plugin/viewer'
import type { HeldCredential } from './login/session.ts'

const meta = (name: string): string => document.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? ''

/** The server serves its own build: no Vite meta tags, one login link, and the page connects to its own origin. */
const served = meta('maocode-served') === '1'
viewer.served = served
// The served page's own origin says which machine is reading it: the login link names 127.0.0.1, a LAN or tailnet bind
// is another machine's browser, and the first-run card is only ever the host's own setup.
viewer.remote = remoteView({ served, hostname: globalThis.location.hostname })

const loginCodeOf = (hash: string): string => (hash.startsWith('#login=') ? hash.slice('#login='.length) : '')

/**
 * A login link's fragment is a one-use credential. Read it, take it out of the URL, and only then do anything that can
 * await: nothing this page logs, keeps in history or hands to a `Referer` may carry the code.
 */
const fragmentCode = loginCodeOf(globalThis.location.hash)
if (fragmentCode !== '') globalThis.history.replaceState(null, '', `${globalThis.location.pathname}${globalThis.location.search}`)

// The theme this browser painted last, before the first frame; the installation's `web.theme` follows once connected.
PageTheme.apply(PageTheme.stored())

const container = document.getElementById('app')
if (container === null) throw new Error('the page has no #app element; restore index.html.')

/**
 * Four ways in: the server's own build (the login link in the fragment, or a kept session, connects to this origin); a
 * pairing link in the fragment opens the pairing page; `?relay=1`, or a page served without a transport of its own,
 * connects through the relay with the credentials this browser paired with; otherwise the address the page was given.
 * The pairing page and the relay client (its X25519/AES-GCM handshake) load only on their paths.
 */
const declarations = () => ({ served, search: globalThis.location.search, ws: meta('maocode-ws'), token: meta('maocode-token') })
const connection = () => connectionOf(declarations())
// Pictures and videos a thread shows are fetched over HTTP from the server that stores them, never inlined as data.
viewer.artifactBase = artifactBaseOf(declarations())

const relayConnection = async () => {
  const [{ Pairing }, { RelaySocket }] = await Promise.all([import('./pair.ts'), import('@maocode/relay/client')])
  const paired = Pairing.stored()
  if (Option.isNone(paired)) return Option.none()
  return Option.some(
    kernelClientLayer({ url: RelaySocket.url(paired.value), token: paired.value.token }).pipe(
      Layer.provide(RelaySocket.layer(paired.value)),
      Layer.provide(BrowserSocket.layerWebSocketConstructor),
      Layer.orDie,
    ),
  )
}

const devConnection = () => {
  const url = meta('maocode-ws')
  const token = meta('maocode-token')
  if (url === '' || token === '')
    throw new Error(
      'this browser is not paired and the page has no maocode-ws/maocode-token meta tags: open a pairing link from `mao pair`, or run the dev server with `pnpm run dev`.',
    )
  return kernelClientLayer({ url, token }).pipe(Layer.provide(BrowserSocket.layerWebSocketConstructor), Layer.orDie)
}

const showLogin = async (props: {
  readonly mode: 'signin' | 'expired' | 'exposure' | 'plugin-off'
  readonly error?: string
  readonly hint?: string
  readonly plugin?: string
}) => {
  const { mountLogin } = await import('./login/login-page.ts')
  mountLogin(props)
}

/** The app's connection is the page's own origin, over the WebSocket scheme. */
const wsOrigin = globalThis.location.origin.replace(/^http/, 'ws')

/**
 * Follows the session on the shell's own connection: the watch checks over it from then on, so a served page opens one
 * WebSocket (the shell's) and never a throwaway one per check.
 */
const followSession = (credential: HeldCredential, client: TransportClient) => {
  void (async () => {
    const [{ LoginSession }, { watchHeldSession }] = await Promise.all([import('./login/session.ts'), import('./login/session-watch.ts')])
    await Effect.runPromise(
      watchHeldSession({
        check: LoginSession.watchedOn(client, credential),
        onExpired: Effect.sync(() => {
          // The running app owns its own root: reloading is the one plain way to give the page the sign-in screen, and the
          // fresh load finds no session, so it never mounts the app again. The address keeps the thread it was opened at.
          LoginSession.clear()
          globalThis.location.reload()
        }),
      }),
    )
  })()
}

/** The shell's welcome, where a served page starts following its session: it runs once the connection is live. */
const followOnConnect = (credential: HeldCredential) => Effect.flatMap(KernelClient, client => Effect.sync(() => followSession(credential, client)))

/** The served page: a link's code (a login link, an invitation) is traded for a session and kept; a kept session is
 * proven and reused. A browser holding neither, at this machine, gets the server's own credential (PP7) and skips the
 * sign-in screen; everyone else signs in.
 */
const servedConnection = async () => {
  const { LoginSession } = await import('./login/session.ts')
  const enterLocal = async () => {
    const local = await Effect.runPromise(LoginSession.local())
    if (Option.isNone(local)) return false
    viewer.participant = Option.some(local.value.participant.id)
    const credential = LoginSession.localCredential(local.value.token)
    mountShell(
      kernelClientLayer({ url: wsOrigin, token: credential.current(), renewToken: credential.renew }).pipe(
        Layer.provide(BrowserSocket.layerWebSocketConstructor),
        Layer.orDie,
      ),
      followOnConnect(credential),
    )
    return true
  }
  let session = LoginSession.stored()
  if (fragmentCode !== '') {
    const outcome = await Effect.runPromise(
      LoginSession.signIn(fragmentCode).pipe(
        Effect.match({
          onSuccess: session => ({ _tag: 'signed-in' as const, session }),
          onFailure: failure => ({ _tag: 'refused' as const, failure }),
        }),
      ),
    )
    if (outcome._tag === 'refused') {
      if (await enterLocal()) return
      return showLogin({ mode: 'signin', error: outcome.failure.message, hint: outcome.failure.hint })
    }
    session = Option.some(outcome.session)
  }
  if (Option.isNone(session)) {
    if (await enterLocal()) return
    return showLogin({ mode: 'signin' })
  }
  viewer.participant = Option.some(session.value.participant.id)
  const token = session.value.token
  // The normal load: the shell mounts on its own connection and the kept session is checked on it, so the composer never
  // waits for a throwaway socket (one round of handshake, Welcome and `ui.contributions` less: `bench/tti`). A refusal
  // reloads this tab onto the strict path below, which probes before anything mounts and names the reason.
  if (!LoginSession.takeStrict()) {
    const strictReload = () => {
      LoginSession.strictNext()
      globalThis.location.reload()
    }
    mountShell(
      kernelClientLayer({ url: wsOrigin, token }).pipe(
        Layer.provide(BrowserSocket.layerWebSocketConstructor),
        Layer.tapError(error => Effect.sync(() => (error._tag === 'Disconnected' ? undefined : strictReload()))),
        Layer.orDie,
      ),
      // Follow the session on this same connection, then check it once: a refusal reloads onto the strict path below.
      Effect.flatMap(KernelClient, client =>
        Effect.sync(() => followSession({ current: () => token }, client)).pipe(Effect.andThen(LoginSession.check(client))),
      ).pipe(Effect.map(problem => (problem === 'served' || problem === 'unreachable' ? undefined : strictReload()))),
    )
    return
  }
  const problem = await Effect.runPromise(LoginSession.probe(token))
  if (problem === 'expired') {
    LoginSession.clear()
    if (await enterLocal()) return
    return showLogin({ mode: 'expired', error: 'the server no longer accepts this session', hint: 'Run `mao web login` for a fresh link.' })
  }
  if (problem === 'exposure') return showLogin(await Effect.runPromise(LoginSession.unservedUi(session.value.token)))
  if (problem === 'unreachable')
    return showLogin({
      mode: 'signin',
      error: 'could not reach this server',
      hint: 'Check that the `mao serve` process is still running, then reload the page.',
    })
  if (problem === 'broken')
    return showLogin({
      mode: 'signin',
      error: 'this page and the server do not agree on what they can call',
      hint: 'Reload the page; if it persists, update maocode so the served page and the server come from one build.',
    })
  const credential = { current: () => token }
  mountShell(kernelClientLayer({ url: wsOrigin, token }).pipe(Layer.provide(BrowserSocket.layerWebSocketConstructor), Layer.orDie), followOnConnect(credential))
}

/**
 * The shell root (`shell/root.ts`) on the page's registry, for the page's lifetime: its Commands get the connection and
 * the layout store, and the WebMCP glue (`page-agent.ts`) is a chunk of its own, fetched only once that plugin is on.
 * `connected` runs beside the shell once its connection is welcomed (the served page checks its kept session there).
 */
const mountShell = (resources: Layer.Layer<KernelClient>, connected: Effect.Effect<void, never, KernelClient> = Effect.void) => {
  // `?setup` is the first run as a page of its own, on the same connection; it loads only on its path.
  if (BootFlags.read(globalThis.location.search).setup) {
    Effect.runFork(Effect.promise(() => import('./setup-page.ts')).pipe(Effect.flatMap(setup => setup.mountSetupPage({ container, resources }))))
    return
  }
  const { ShellRoot } = makeShellRoot({
    registry: pageRegistry,
    loadShellActions,
    pageAgent: options =>
      Stream.unwrap(Effect.promise(() => import('./page-agent.ts')).pipe(Effect.map(glue => glue.pageAgent({ ...options, registry: pageRegistry })))),
  })
  // Built once in the page's scope: a layer provided to the mount alone would close the connection once mounted.
  const services = (devtools: Layer.Layer<never>) => Layer.build(Layer.merge(Layer.provideMerge(layoutStoreLayer, resources), devtools))
  // The page's own identity, from the one connection the shell shares, before the shell draws with it.
  const adoptViewer = Effect.flatMap(KernelClient, client => Effect.sync(() => void (viewer.participant = Option.some(client.participant.id))))
  // Some children infer their requirements as `any`; the root needs the connection and the layout store, given here.
  const mounted = (context: Context.Context<KernelClient | LayoutStore>): Effect.Effect<unknown, never, Scope.Scope> =>
    BrowserHost.mountEffect(ShellRoot, {}, container).pipe(Effect.provide(context))
  Effect.runFork(
    Effect.scoped(
      islandDevtools().pipe(
        Effect.flatMap(services),
        Effect.flatMap(context =>
          adoptViewer.pipe(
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
  // A replay page needs no connection at all: `?replay=<url>` loads a served archive, a bare `?replay` asks for one. It
  // draws the real thread view over the recorded answers, so it loads its own chunk and never the transport.
  if (BootFlags.read(globalThis.location.search).replay !== undefined) {
    const { mountReplayPage } = await import('./replay/page.ts')
    return Effect.runPromise(mountReplayPage({ container, search: globalThis.location.search }))
  }
  if (served) return servedConnection()
  if (BootFlags.read(globalThis.location.search).gallery) {
    const { mountGallery } = await import('./gallery-page.ts')
    return mountGallery(container)
  }
  if (globalThis.location.hash.length > 1) {
    const { Pairing } = await import('./pair.ts')
    const pairing = Pairing.linkOf(globalThis.location.hash)
    if (Option.isSome(pairing)) {
      const { mountPairing } = await import('./pair-page.ts')
      return mountPairing(pairing.value, container)
    }
  }
  const relay = connection() === 'relay' ? await relayConnection() : Option.none()
  const resources = Option.getOrElse(relay, devConnection)
  mountShell(resources)
}

registerServiceWorker()
// A lazy chunk a newer build removed: reload onto that build instead of a view that cannot load.
BuildSkew.watchPreloadErrors()
// A blank tab is the worst failure mode: anything `start` throws becomes a readable screen with the next step
// (over plain HTTP, that step is an HTTPS origin or an SSH tunnel: there is no `crypto.subtle` on this one). The screen's
// wording is a chunk of its own, fetched by a page that failed to boot and never by one that boots.
void start().catch(async error => {
  const { bootFailureView, showBootFailure } = await import('./boot-failure.ts')
  showBootFailure(container, bootFailureView({ error, secureContext: globalThis.isSecureContext, origin: globalThis.location.origin }))
})
