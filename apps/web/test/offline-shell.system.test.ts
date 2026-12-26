import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { goOffline, openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * The offline shell: an installed notrecode opens without a network, and holds no secret while it does.
 *
 * One online load, then Chromium is put offline and the page reloaded. What this proves, at 1280 and 390 px, light and
 * dark:
 * - the page still draws: the cached shell with the offline notice, and the one next step (`notre serve`, then a reload);
 * - the cache holds exactly the shell, the manifest and the icons the page declares — a response the server answers with
 *   HTML is never stored, and its single-page fallback answers a missing `/assets/*` chunk with `index.html`, token meta
 *   and all, which is the leak this pins;
 * - no cached body carries the transport token, under any name;
 * - the offline page never claims to be connected;
 * - a new build's worker opens its own cache, carries the offline shell over and drops every other build's cache with
 *   the chunks it held, so the cache never grows past one build.
 *
 * The connection dot is the web design port's (W6); this test reads its status and never writes it. The dot names it in
 * its title only: the words are the status strip's, drawn while the page is not connected.
 *
 * Screenshots under `apps/web/artifacts/offline-shell/` with `NOTRECODE_SCREENSHOTS=1`.
 */
const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'desktop-dark', width: 1280, height: 800, colorScheme: 'dark' },
  { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true },
  { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark', touch: true },
]

/** The shell's cache, by the name `public/sw.js` opens it under: the build in the URL of the worker that controls the page. */
const cacheNameOf = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const build = new URL(navigator.serviceWorker.controller?.scriptURL ?? location.href).searchParams.get('build')
      return build === null ? 'notrecode-shell' : `notrecode-shell-${build}`
    }),
  )
/** The cache of the next build, registered the way a page served by `notre serve` registers it. */
const nextBuild = 'b2'
const nextCacheName = `notrecode-shell-${nextBuild}`
/** The page's conditional-read answers (`src/web/answer-store.ts`): no build owns them, so no activate drops them. */
const answerCacheName = 'notrecode-answers-v1'
const offlineShell = '[data-offline-shell]'
/**
 * A chunk name the dev server does not have: its single-page fallback answers with `index.html`, token meta included.
 * A service worker that caches by path prefix, or by a 200 alone, keeps the page's secret.
 */
const missingChunk = '/assets/not-a-chunk-0f9e8d7c.js'
/** A boot chunk a built shell names, and a chunk it does not: what an older build's cache holds. */
const bootChunk = '/assets/boot-0a1b2c3d.js'
const otherChunk = '/assets/settings-4e5f6a7b.js'
/** A cache that is not ours: another thing served from this origin owns it, and activating a build must not empty it. */
const foreignCacheName = 'another-app-shell'

interface CachedEntry {
  readonly url: string
  readonly contentType: string
  readonly body: string
}

/** Every response in one cache, as the test reads it: its URL, its type and its body. */
const cachedEntries = (page: Page, name: string): Effect.Effect<ReadonlyArray<CachedEntry>> =>
  Effect.promise(() =>
    page.evaluate(async cacheName => {
      const cache = await caches.open(cacheName)
      const requests = await cache.keys()
      return Promise.all(
        requests.map(async request => {
          const response = await cache.match(request)
          return {
            url: request.url,
            contentType: response?.headers.get('content-type') ?? '',
            body: (await response?.text()) ?? '',
          }
        }),
      )
    }, name),
  )

/** A path the cache may hold: the shell, the manifest, an icon, or a built asset named by its content hash. */
const allowedPath = (pathname: string): boolean =>
  pathname === '/' || pathname === '/manifest.webmanifest' || pathname.startsWith('/icons/') || /^\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/u.test(pathname)

/** Wait until the shell's cache holds the shell page: the online navigation stored it. */
const shellCached = (page: Page, name: string) =>
  Effect.promise(() =>
    // Not `waitForFunction`: it takes the promise an async check returns for a yes, and never waits.
    page.evaluate(async cacheName => {
      const cache = await caches.open(cacheName)
      while ((await cache.match('/')) === undefined) await new Promise(resolve => requestAnimationFrame(resolve))
    }, name),
  )

describe('offline shell', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'starts offline from a cache that holds the shell and no secret, and drops what it may not keep on activate',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const capturing = globalThis.process?.env['NOTRECODE_SCREENSHOTS'] === '1'
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]))
          if (capturing) yield* fs.makeDirectory(path.join(paths.artifacts, 'offline-shell'), { recursive: true })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
            assert.isNotNull(token, 'the dev page carries the transport token (this test would prove nothing without it)')

            // One online load with the worker in control: the shell and the page's own assets are fetched through it.
            yield* Effect.promise(() => page.reload())
            yield* Effect.promise(() => page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 0 }))
            const cacheName = yield* cacheNameOf(page)
            yield* shellCached(page, cacheName)

            // The manifest, and every icon the page and the manifest declare: what an installed app draws before any
            // network answer — on a phone, the home screen icon is the only notrecode a user sees.
            const declaredIcons = yield* Effect.promise(() =>
              page.evaluate(async () => {
                const links = [...document.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')].map(link => link.getAttribute('href') ?? '')
                const manifest: { icons?: ReadonlyArray<{ src: string }> } = await fetch('/manifest.webmanifest').then(response => response.json())
                return [...links, ...(manifest.icons ?? []).map(icon => icon.src)].filter(href => href !== '')
              }),
            )
            const cachedPaths = (yield* cachedEntries(page, cacheName)).map(entry => new URL(entry.url).pathname)
            for (const icon of declaredIcons) {
              assert.include(cachedPaths, icon, `${icon} is in the shell cache: an installed app draws it before the network answers`)
            }

            // The trap: the server answers a missing chunk with the page, token meta and all. Nothing may keep it.
            const fallback = yield* Effect.promise(() =>
              page.evaluate(async chunk => {
                const response = await fetch(chunk)
                const text = await response.text()
                return { contentType: response.headers.get('content-type') ?? '', token: text.includes('notrecode-token') }
              }, missingChunk),
            )
            assert.include(fallback.contentType, 'text/html', 'the fallback answers a missing chunk with the page')
            assert.isTrue(fallback.token, 'the page the fallback serves carries the token meta tag')

            const entries = yield* cachedEntries(page, cacheName)
            for (const entry of entries) {
              const pathname = new URL(entry.url).pathname
              assert.isTrue(allowedPath(pathname), `${entry.url} is in the shell cache but is not the shell, the manifest, an icon or a hashed asset`)
              // Only the sanitized shell may be stored as a page: an asset path that answered HTML is a leak.
              if (pathname !== '/') assert.notInclude(entry.contentType, 'text/html', `${entry.url} holds a page, not an asset`)
              assert.notInclude(entry.body, token ?? 'no token', `${entry.url} holds the transport token`)
              // The tag, not its name: the page's own boot script names it in the selector it reads the token with.
              assert.notMatch(entry.body, /<meta[^>]*notrecode-token/u, `${entry.url} holds a page with a token meta tag`)
            }
            const shell = entries.find(entry => new URL(entry.url).pathname === '/')
            assert.isDefined(shell, 'the shell page is cached')
            assert.include(shell.body, 'data-offline-shell', 'the cached shell draws the offline state')

            // Offline: the shell still draws, names the one next step, and claims no connection it does not have.
            yield* goOffline(page)
            yield* Effect.promise(() => page.reload().catch(() => undefined))
            yield* Effect.promise(() => page.locator(offlineShell).waitFor({ timeout: 0 }))
            const offline = yield* Effect.promise(() => page.locator(offlineShell).innerText())
            assert.include(offline, 'notre serve', `the offline shell names the one next step to copy: ${offline}`)
            assert.include(offline.toLowerCase(), 'reload', `the offline shell says the page comes back with a reload: ${offline}`)
            assert.isNotNull(yield* Effect.promise(() => page.locator('#app').boundingBox()), 'the offline shell occupies the page')
            const claimed = yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').count())
            assert.strictEqual(claimed, 0, 'the offline page claims a connection it does not have')
            // The chunk the fallback answered was never stored, so offline nothing hands that page back.
            const offlineChunk = yield* Effect.promise(() =>
              page
                .evaluate(async chunk => (await fetch(chunk)).status, missingChunk)
                .then(status => String(status))
                .catch(() => 'refused'),
            )
            assert.strictEqual(offlineChunk, 'refused', 'the shell cache served the fallback page offline')
            yield* paths.shoot(page, `offline-shell/${viewport.name}-01-offline.png`)

            yield* Effect.promise(() => page.context().setOffline(false))
            yield* Effect.promise(() => page.reload())
            yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 0 }))
            const dot = yield* Effect.promise(() => page.locator('#connection').getAttribute('data-tip'))
            assert.strictEqual(dot, 'Connection connected', 'the connection dot reads the state it is in')
            const notice = yield* Effect.promise(() => page.locator('#connection-notice').count())
            assert.strictEqual(notice, 0, 'a connected page draws no dropped-connection strip')

            // Activate sweeps: an entry the rules no longer allow, and a cache of another generation, both go. A shipped
            // worker is a changed script, so the new generation registers under its own URL; the worker's `activated`
            // state is the signal — it flips once the activate event's own work, the sweep, is done. Chromium holds a
            // skipWaiting worker in `waiting` while the active one still has fetch events in flight, and a busy machine can
            // leave it there past the test's deadline (1 pass in 5 at load ~25, 4 viewports): the reload's requests settle
            // first, so the swap starts from an idle worker.
            yield* Effect.promise(() => page.waitForLoadState('networkidle'))
            const activated = yield* Effect.promise(() =>
              page.evaluate(
                async ({ cacheName, chunk, nextBuild, bootChunk, otherChunk, foreignCacheName }) => {
                  const cache = await caches.open(cacheName)
                  await cache.put(chunk, new Response('<meta name="notrecode-token" content="leaked">', { headers: { 'Content-Type': 'text/html' } }))
                  // A built page's shell names its boot chunks; only those make the carried shell start offline.
                  const script = { headers: { 'Content-Type': 'text/javascript' } }
                  await cache.put(bootChunk, new Response('export {}', script))
                  await cache.put(otherChunk, new Response('export {}', script))
                  const shell = `<!doctype html><script type="module" src="${bootChunk}"></script><div id="app"></div>`
                  await cache.put('/', new Response(shell, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Notrecode-Shell': 'sanitized' } }))
                  await caches.open('notrecode-shell-v0').then(old => old.put('/stale', new Response('stale')))
                  await caches.open(foreignCacheName).then(other => other.put('/another-app', new Response('kept')))
                  const registration = await navigator.serviceWorker.register(`/sw.js?build=${nextBuild}`, { scope: '/' })
                  const worker = registration.installing ?? registration.waiting ?? registration.active
                  if (worker === null) return false
                  if (worker.state === 'activated') return true
                  return new Promise<boolean>(resolve => {
                    worker.addEventListener('statechange', () => {
                      if (worker.state === 'activated') resolve(true)
                    })
                  })
                },
                { cacheName, chunk: missingChunk, nextBuild, bootChunk, otherChunk, foreignCacheName },
              ),
            )
            assert.isTrue(activated, 'the new worker activated')
            const swept = yield* cachedEntries(page, nextCacheName)
            const sweptPaths = swept.map(entry => new URL(entry.url).pathname)
            assert.deepStrictEqual(
              sweptPaths.filter(pathname => pathname === missingChunk),
              [],
              'activating the worker kept an entry the cache rules no longer allow',
            )
            assert.include(sweptPaths, '/', 'the new build carried the offline shell over')
            assert.include(sweptPaths, bootChunk, 'the carried shell starts offline: the chunk it names came with it')
            assert.notInclude(sweptPaths, otherChunk, 'a chunk the carried shell does not name stays with the dropped build')
            const generations = yield* Effect.promise(() => page.evaluate(() => caches.keys()))
            assert.deepStrictEqual(
              generations.filter(key => key.startsWith('notrecode-shell')),
              [nextCacheName],
              'activating the worker kept a cache of another build',
            )
            assert.include(generations, answerCacheName, "activating the worker dropped the page's conditional-read answers")
            assert.include(generations, foreignCacheName, 'activating a build of ours deleted a cache another app on this origin owns')
            assert.isTrue(
              yield* Effect.promise(() =>
                page.evaluate(async name => (await caches.open(name)).match('/another-app').then(found => found !== undefined), foreignCacheName),
              ),
              'activating a build of ours emptied a cache another app on this origin owns',
            )
            yield* Effect.promise(() => page.close())
          }
          // Offline rounds fail their module and socket requests by design; only errors from an online page count.
          assert.deepStrictEqual(
            pageErrors.filter(
              error => !/Failed to fetch|ERR_INTERNET_DISCONNECTED|net::|WebSocket|dynamically imported module|Failed to load resource/.test(error),
            ),
            [],
          )
        }),
      // A real dev server, Chromium, four viewports and two worker activations each: the deadline is the machine's.
      { timeout: 240_000 },
    )
  })
})
