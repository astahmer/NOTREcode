import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { goOffline, openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * The installable app: the manifest and its icons, the service worker registered and controlling the page, the shell
 * cached for offline start without the transport token, the offline start itself, and the install prompt the shell
 * offers when the browser does.
 */
const Manifest = Schema.Struct({
  name: Schema.String,
  display: Schema.String,
  start_url: Schema.String,
  icons: Schema.Array(Schema.Struct({ src: Schema.String, sizes: Schema.String, type: Schema.String, purpose: Schema.String })),
})

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark' },
]

describe('installable app (PWA)', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'serves a manifest with icons, registers the service worker, caches a token-free shell, starts offline and offers install',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]))
          for (const viewport of viewports) {
            const page = yield* open(viewport)

            // The manifest, as the browser reads it from the page's <link rel="manifest">, and every icon it names.
            const manifestUrl = yield* Effect.promise(() => page.locator('link[rel="manifest"]').getAttribute('href'))
            assert.strictEqual(manifestUrl, '/manifest.webmanifest')
            const manifest = yield* Effect.promise(() => page.evaluate(url => fetch(url).then(response => response.json()), manifestUrl ?? ''))
            const decoded = yield* Schema.decodeUnknownEffect(Manifest)(manifest)
            assert.strictEqual(decoded.name, 'NOTREcode')
            assert.strictEqual(decoded.display, 'standalone')
            assert.deepStrictEqual(
              decoded.icons.filter(icon => icon.type === 'image/png').map(icon => `${icon.sizes} ${icon.purpose}`),
              ['192x192 any', '512x512 any', '512x512 maskable'],
            )
            for (const icon of decoded.icons) {
              const type = yield* Effect.promise(() =>
                page.evaluate(src => fetch(src).then(response => (response.ok ? response.headers.get('content-type') : null)), icon.src),
              )
              assert.include(type ?? '', 'image/', `${icon.src} is served`)
            }

            // The service worker registers for the whole app and takes control.
            const script = yield* Effect.promise(() =>
              page.evaluate(() => navigator.serviceWorker.ready.then(registration => registration.active?.scriptURL ?? '')),
            )
            const worker = new URL(script)
            assert.strictEqual(worker.pathname, '/sw.js')
            // One cache per build, named as `public/sw.js` names it from its own address.
            const build = worker.searchParams.get('build')
            const cacheName = build === null ? 'notrecode-shell' : `notrecode-shell-${build}`
            // The worker never competes with the first paint: the page registers it only once it has loaded.
            yield* Effect.promise(() =>
              page.addInitScript(() => {
                const container = navigator.serviceWorker
                const register = container.register.bind(container)
                container.register = (...args) => {
                  document.documentElement.dataset['swRegisteredAt'] = document.readyState
                  return register(...args)
                }
              }),
            )
            yield* Effect.promise(() => page.reload())
            const registeredAt = yield* Effect.promise(() => page.locator('html[data-sw-registered-at]').getAttribute('data-sw-registered-at', { timeout: 0 }))
            assert.strictEqual(registeredAt, 'complete', 'the service worker registers after the load event, not during boot')
            yield* Effect.promise(() => page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 0 }))

            // The cached shell is the page without its secret: no token meta tag, no token value.
            const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
            assert.isNotNull(token)
            const cached = yield* Effect.promise(() =>
              // Not `waitForFunction`: it takes the promise an async check returns for a yes, and never waits.
              page.evaluate(async name => {
                const cache = await caches.open(name)
                for (;;) {
                  const shell = await cache.match('/')
                  if (shell !== undefined) return shell.text()
                  await new Promise(resolve => requestAnimationFrame(resolve))
                }
              }, cacheName),
            )
            assert.include(cached, 'data-offline-shell')
            assert.notInclude(cached, 'notrecode-token')
            assert.notInclude(cached, token ?? 'no token', 'the transport token is never cached')

            // Offline, the shell still starts: the cached page with its offline notice.
            yield* goOffline(page)
            yield* Effect.promise(() => page.reload().catch(() => undefined))
            yield* Effect.promise(() => page.locator('[data-offline-shell]').waitFor({ timeout: 0 }))
            yield* paths.shoot(page, `pwa-${viewport.name}-01-offline.png`)
            yield* Effect.promise(() => page.context().setOffline(false))
            yield* Effect.promise(() => page.reload())
            yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 0 }))

            // The browser offers installation: the shell shows Install, which opens the browser's own prompt.
            yield* Effect.promise(() =>
              page.evaluate(() => {
                const offer = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
                  prompt: () => {
                    Object.assign(globalThis, { notrecodePrompted: true })
                    return Promise.resolve()
                  },
                  userChoice: Promise.resolve({ outcome: 'accepted' }),
                })
                globalThis.dispatchEvent(offer)
              }),
            )
            if (viewport.width < 768) yield* Effect.promise(() => page.locator('#phone-nav-search').click())
            yield* Effect.promise(() => page.locator('#install-app').waitFor({ timeout: 0 }))
            yield* paths.shoot(page, `pwa-${viewport.name}-02-install.png`)
            yield* Effect.promise(() => page.locator('#install-app').click())
            yield* Effect.promise(() => page.waitForFunction(() => 'notrecodePrompted' in globalThis, undefined, { timeout: 0 }))
            yield* Effect.promise(() => page.locator('#install-app').waitFor({ state: 'detached', timeout: 0 }))
            yield* Effect.promise(() => page.close())
          }
          // An offline reload fails its module and socket requests by design; only errors from an online page count.
          assert.deepStrictEqual(
            pageErrors.filter(
              error => !/Failed to fetch|ERR_INTERNET_DISCONNECTED|net::|WebSocket|dynamically imported module|Failed to load resource/.test(error),
            ),
            [],
            'no page errors',
          )
        }),
      // Justified: one dev process and Chromium, two pages with a service worker install, an offline and two reloads.
      90_000,
    )
  })
})
