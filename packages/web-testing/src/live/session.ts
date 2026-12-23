import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Record, Scope, Semaphore } from 'effect'
import { stopSupervisorOnClose } from '@notrecode/serve-testing/scratch-supervisor'
import { checkout } from '../checkout.ts'
import type { openSession } from '../session.ts'
import { pageLogs, waitStep } from '../see.ts'
import type { Viewport } from '../viewports.ts'
import { touchHolds } from '../act.ts'
import { documentInProcess } from './document.ts'
import { styledAway } from './drawn.ts'
import { hold } from './input.ts'
import { navigations } from './navigation.ts'
import { type LiveDocument, LivePage } from './page.ts'
import type { PageSocket } from './sockets.ts'
import { pointerOver } from './select.ts'
import { topLayer } from './top-layer.ts'

export { NeedsBrowser } from './needs-browser.ts'

/**
 * Whether the live cases run in Chromium this time, on the dev server a browser test boots: to take the pictures people
 * review (`NOTRECODE_SCREENSHOTS=1`), or to compare both (`NOTRECODE_LIVE_IN_BROWSER=1`).
 */
export const inBrowser = globalThis.process.env.NOTRECODE_SCREENSHOTS === '1' || globalThis.process.env.NOTRECODE_LIVE_IN_BROWSER === '1'

/** The time one live case may take: a server's boot on a busy machine, or a dev server's and a browser's. */
export const liveTimeout = inBrowser ? 180_000 : 120_000

/** Where the page connects: the server's address and the token it lets in. */
interface LiveServer {
  readonly wsUrl: string
  readonly token: string
  readonly second?: { readonly participant: string; readonly token: string } | undefined
}

/**
 * What draws the page and what answers it. The app gives both (`apps/web/test/fixtures/live-app.ts`): this package
 * cannot import the app that tests itself with it.
 */
export interface LiveApp<R> {
  /** What the app's stylesheet hides and a test may meet, as a selector: a drawer's closed state. */
  readonly undrawn?: string
  /** Boots the server on the scratch home; it stops with the scope. */
  readonly server: (options: { readonly home: string; readonly args: ReadonlyArray<string> }) => Effect.Effect<LiveServer, unknown, R>
  /** Draws the page in `container` at the address the location holds; the answer takes it down. */
  readonly mount: (options: {
    readonly container: HTMLElement
    readonly server: LiveServer
    readonly token: string
    /** Opens the page's connection: the test hears its frames, and may answer in the server's place. */
    readonly connect: (url: string, protocols: ReadonlyArray<string>) => PageSocket
  }) => Promise<() => Promise<void>>
}

export interface LiveOptions {
  readonly devArgs?: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly artifacts?: string
  readonly lastFolder?: string
  /** Chromium's own flags: read only when the same case runs in a real browser. */
  readonly browserArgs?: ReadonlyArray<string>
}

/** What a server may read of this machine: where programs are, and the runner's own switches. No account, key or home. */
const inherited =
  /^(?:PATH|TMPDIR|TEMP|TMP|LANG|LC_\w+|TZ|USER|LOGNAME|SHELL|TERM|CI|NO_COLOR|FORCE_COLOR|NODE_\w+|VITEST\w*|TEST|DEV|PROD|MODE|SSR|BASE_URL|NIX_\w+|NOTRECODE_TEST_\w+)$/u

/**
 * The process's environment for the session's life: what `inherited` names, and `env`. The server runs in this process,
 * so what it reads and what it starts sees only that (golden rule 18), and the runner gets its own back at the end.
 */
const sealed = (env: Readonly<Record<string, string | undefined>>) => {
  const { process } = globalThis
  const become = (next: Readonly<Record<string, string | undefined>>) => {
    for (const name of Object.keys(process.env)) if (next[name] === undefined) delete process.env[name]
    for (const [name, value] of Object.entries(next)) if (value !== undefined) process.env[name] = value
  }

  return Effect.acquireRelease(
    Effect.sync(() => {
      const before = { ...process.env }
      become({ ...Record.filter(before, (_, name) => inherited.test(name)), ...env })
      return before
    }),
    before => Effect.sync(() => become(before)),
  )
}

const meta = (name: string, content: string) => {
  const tag = document.createElement('meta')
  tag.setAttribute('name', name)
  tag.setAttribute('content', content)
  document.head.append(tag)
}

/** The page's document, empty: no element, listener target or stored choice of the page before it. */
const emptied = () => {
  document.head.replaceChildren()
  document.body.replaceChildren()
  topLayer.clear()
  pointerOver.set(null)
}

/** The answer to a synchronous request, in happy-dom's own shape (`ISyncResponse`). */
interface SyncAnswer {
  readonly status: number
  readonly statusText: string
  readonly ok: boolean
  readonly url: string
  readonly redirected: boolean
  readonly headers: Headers
  readonly body: null
}

/** What answers a request before happy-dom sends it (its `IFetchInterceptor`). */
interface Interceptor {
  readonly beforeAsyncRequest: (context: { readonly request: Request }) => Promise<Response | undefined>
  readonly beforeSyncRequest: (context: { readonly request: Request }) => SyncAnswer
}

const refused = (address: string) => new TypeError(`fetch failed: a live page is offline, so ${address} was not asked.`)

/** The page's own requests: its origin serves nothing, and no other is asked. */
const offline: Interceptor = {
  beforeAsyncRequest: async ({ request }) => {
    const { origin, protocol } = new URL(request.url)
    if (protocol === 'data:' || protocol === 'blob:') return undefined
    if (origin === globalThis.location.origin) return new Response('', { status: 404 })
    throw refused(request.url)
  },
  beforeSyncRequest: ({ request }) => ({
    status: 404,
    statusText: 'Not Found',
    ok: false,
    url: request.url,
    redirected: false,
    headers: new Headers(),
    body: null,
  }),
}

/** Node's own, read before any document replaces them. */
const { fetch: nodeFetch, AbortController: NodeAbortController } = globalThis

/** A signal Node's `fetch` takes: the server's code makes its own from the document's `AbortController`. */
const nodeSignal = (signal: AbortSignal) => {
  const controller = new NodeAbortController()
  if (signal.aborted) controller.abort(signal.reason)
  else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
  return controller.signal
}

/**
 * The document replaces the process's `fetch`, and the server runs in the same process. A request for another origin is
 * the server's: it leaves through Node's own `fetch`, because a page's drops the `Origin` a server may set and logs
 * every refusal as the page's error. It reaches this machine only.
 */
const sortedFetch =
  (pageFetch: typeof fetch): typeof fetch =>
  async (input, init) => {
    const address = new URL(input instanceof Request ? input.url : String(input), globalThis.location.href)
    if (!address.protocol.startsWith('http') || address.origin === globalThis.location.origin) return pageFetch(input, init)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname)) throw refused(address.href)
    const signal = init?.signal
    return nodeFetch(address.href, signal === undefined || signal === null ? init : { ...init, signal: nodeSignal(signal) })
  }

/** happy-dom's own window controls, there while the process has its document. */
interface WindowControls {
  readonly setViewport: (size: { readonly width: number; readonly height: number }) => void
  readonly settings: {
    readonly device: { prefersColorScheme: string; prefersReducedMotion: string }
    readonly fetch: { disableSameOriginPolicy: boolean; interceptor: Interceptor | null }
  }
}

const isWindowControls = (value: unknown): value is WindowControls =>
  typeof value === 'object' && value !== null && 'setViewport' in value && 'settings' in value

/** The document's controls, read after `documentInProcess`. */
const windowControls = Effect.suspend(() => {
  const found: unknown = 'happyDOM' in globalThis ? globalThis.happyDOM : undefined
  return isWindowControls(found)
    ? Effect.succeed(found)
    : Effect.die(new Error('this process has no happy-dom window: open the document before a live session.'))
})

/**
 * The browser tests' session (`openSession`) without a browser: the server boots in the test's own process and the page
 * is drawn in its document, on the page's own connection to that server. `open` answers a page the kit's helpers and a
 * browser test's own steps drive unchanged (`live/page.ts`).
 *
 * It cannot prove, and refuses where it can tell: layout and sizes, scrolling, computed styles and what only a style
 * rule hides (the page's own code reads the viewport, a style rule does not), drag and touch gestures, several pages at
 * once, another origin's page, cross-origin rules, the service worker, the built or Vite-served bundle, a plugin's frame.
 *
 * It cannot prove, and does not notice: what lies on top of what (a press lands on an element another one covers, unless
 * a modal dialog holds the page), and a real focus ring or a browser's own text editing, which are imitated; Back or Forward
 * across a load, which draws the page again in a browser and here only moves the address.
 */
const drawnHere = <R>(app: LiveApp<R>) =>
  Effect.fn('live session open')(function* (script: string, options: LiveOptions = {}) {
    yield* documentInProcess
    const controls = yield* windowControls
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { web } = yield* checkout
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-live-' })
    const home = path.join(scratch, 'home')
    const userHome = path.join(scratch, 'user-home')
    const scriptFile = path.join(scratch, 'turns.json')
    yield* fs.makeDirectory(home, { recursive: true })
    yield* fs.makeDirectory(userHome, { recursive: true })
    yield* fs.writeFileString(scriptFile, script)
    yield* stopSupervisorOnClose({ home })
    yield* sealed({
      HOME: userHome,
      // A scratch home is removed under a process still ending: its compile cache would race that removal.
      NOTRECODE_COMPILE_CACHE: 'off',
      NOTRECODE_SCRIPTED_MODEL: scriptFile,
      NOTRECODE_WEB_SETTINGS_OPENS_IN: 'overlay',
      NOTRECODE_WEB_SETUP_OPENS: 'never',
      ...options.env,
      NOTRECODE_OPEN: '0',
    })
    topLayer.install()
    styledAway.selector = app.undrawn
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const { fetch } = controls.settings
        const before = { ...fetch }
        const pageFetch = globalThis.fetch
        Object.assign(fetch, { disableSameOriginPolicy: true, interceptor: offline })
        globalThis.fetch = sortedFetch(pageFetch)
        return { before, pageFetch }
      }),
      ({ before, pageFetch }) =>
        Effect.sync(() => {
          Object.assign(controls.settings.fetch, before)
          globalThis.fetch = pageFetch
        }),
    )

    const devArgs = options.devArgs ?? []
    const server = yield* app.server({ home, args: devArgs })
    const projectAt = devArgs.indexOf('--project')
    const lastFolder = options.lastFolder ?? (projectAt === -1 ? '' : (devArgs[projectAt + 1] ?? ''))
    const pageErrors: Array<string> = []
    const opening = yield* Semaphore.make(1)
    // A page lives as long as its session, as a browser's does.
    const scope = yield* Effect.scope
    let current: LivePage | undefined
    yield* navigations((address, entry) => {
      current?.load(address, entry).catch((cause: unknown) => {
        pageErrors.push(String(cause))
        current?.emit('pageerror', cause instanceof Error ? cause : new Error(String(cause)))
      })
    })

    const draws = (token: string, connect: LivePage['connect']): LiveDocument => {
      let takeDown: (() => Promise<void>) | undefined
      return {
        resize: size => controls.setViewport(size),
        mount: async () => {
          emptied()
          meta('notrecode-ws', server.wsUrl)
          meta('notrecode-server', server.wsUrl.replace(/^ws/u, 'http'))
          meta('notrecode-token', token)
          const container = document.createElement('div')
          container.id = 'app'
          document.body.append(container)
          if (lastFolder !== '' && globalThis.localStorage.getItem('notrecode.newThread') === null)
            globalThis.localStorage.setItem('notrecode.newThread', JSON.stringify({ project: lastFolder, host: '' }))
          takeDown = await app.mount({ container, server, token, connect })
        },
        unmount: async () => {
          await takeDown?.()
          takeDown = undefined
          emptied()
        },
      }
    }

    const openAt = (viewport: Viewport, address: string, as?: string) =>
      Effect.acquireRelease(
        Effect.promise(async () => {
          await current?.close()
          // Each page is a browser of its own, as `browser.newPage` gives: nothing of the page before it is remembered.
          globalThis.localStorage.clear()
          globalThis.sessionStorage.clear()
          globalThis.history.replaceState(null, '', address)
          controls.setViewport({ width: viewport.width, height: viewport.height })
          controls.settings.device.prefersColorScheme = viewport.colorScheme ?? 'light'
          controls.settings.device.prefersReducedMotion = 'reduce'
          const second = as === undefined ? undefined : server.second
          if (as !== undefined && second?.participant !== as) throw new Error(`no server token for ${as}: name it in NOTRECODE_WEB_SECOND_PARTICIPANT.`)
          const drawn = draws(second?.token ?? server.token, (url, protocols) => live.connect(url, protocols))
          const live: LivePage = new LivePage({ document: drawn, size: { width: viewport.width, height: viewport.height } })
          pageLogs.set(live.page, { errors: pageErrors, failures: [] })
          touchHolds.set(live.page, hold)
          current = live
          await drawn.mount()
          return live
        }),
        live => Effect.promise(() => live.close()),
      ).pipe(
        Scope.provide(scope),
        opening.withPermit,
        Effect.map(live => live.page),
      )

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const own = globalThis.console.error
        const heard = (event: ErrorEvent) => {
          pageErrors.push(event.message)
          current?.emit('pageerror', event.error ?? new Error(event.message))
        }
        globalThis.console.error = (...parts: ReadonlyArray<unknown>) => {
          const text = parts.map(String).join(' ')
          pageErrors.push(text)
          current?.emit('console', { type: () => 'error', text: () => text })
          own(...parts)
        }
        globalThis.addEventListener('error', heard)
        return { own, heard }
      }),
      ({ own, heard }) =>
        Effect.sync(() => {
          globalThis.console.error = own
          globalThis.removeEventListener('error', heard)
        }),
    )

    return {
      home,
      pageErrors,
      openAt: (viewport: Viewport, address: string) => openAt(viewport, address),
      open: (viewport: Viewport, as: { readonly as?: string } = {}) =>
        openAt(viewport, '/', as.as).pipe(
          Effect.tap(page => waitStep({ page, step: 'the page connects', locator: page.locator('#connection[data-status="connected"]'), state: 'attached' })),
        ),
      paths: {
        root: web,
        dev: path.join(web, 'src', 'dev.ts'),
        artifacts: options.artifacts ?? path.join(web, 'artifacts'),
        // The pictures are taken when the same case runs in a browser (`in-browser.ts`).
        shoot: (_page: Page, _name: string): Effect.Effect<void> => Effect.void,
      },
    }
  })

type Session = Effect.Success<ReturnType<typeof openSession>>

/** The session a live case opens: drawn in the test's process, or the browser one when pictures are taken. Both answer the same. */
export const openLive = <R>(app: LiveApp<R>) => {
  const here = drawnHere(app)

  return Effect.fn('live session open')(function* (script: string, options: LiveOptions = {}) {
    if (inBrowser) return yield* (yield* Effect.promise(() => import('../session.ts'))).openSession(script, options)
    const session: Session = yield* here(script, options)

    return session
  })
}
