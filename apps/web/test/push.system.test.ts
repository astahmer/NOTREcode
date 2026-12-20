import { assert, describe, it } from '@effect/vitest'
import { Context, Effect, FileSystem, Layer, Path } from 'effect'
import { KeyFormat, SecureRandom, Signature } from 'effect/crypto'
import { openSession, openSettings, platform, seeAttached, seeText, settingsTab, type Viewport } from '@notrecode/web-testing'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]

/** The VAPID key pair the dev server signs with: generated here, handed over as its secret, never printed. */
const vapidJwk = Effect.gen(function* () {
  const services = yield* Layer.build(Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)))
  const signatures = Context.get(services, Signature.Signature)
  const pair = yield* signatures.generateKeyPair(Signature.ecdsaP256)
  return yield* KeyFormat.encode(KeyFormat.jwk, pair.privateKey)
})

/**
 * A project whose config turns Web Push on for the inbox. A project file is how a session opts into `inbox.webPush`
 * without editing the installation: the dev entry rewrites `<home>/config.json` on every start, the project stays.
 */
const projectWithWebPush = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-push-project-' })
  yield* fs.makeDirectory(path.join(project, '.notrecode'), { recursive: true })
  yield* fs.writeFileString(
    path.join(project, '.notrecode', 'config.json'),
    `${JSON.stringify(
      {
        plugins: {
          builtin: { inbox: { config: { webPush: { vapidKey: 'secret:VAPID', subject: 'mailto:notifications@notrecode.test' } } } },
        },
      },
      null,
      2,
    )}\n`,
  )

  return project
})

/**
 * What the inbox's delivery tap sends a device (`PushPayload` in plugins/inbox/src/web-push/plugin.ts). The payloads the
 * worker handles arrive here as data events, exactly as a push service would deliver them over a real subscription.
 */
const payloads = {
  inbox: { title: 'A browser asks to sign in', label: 'K7Q2', tag: 'row-1', url: '/threads/1', thread: 'thread-1', category: 'approval', silent: false },
  silent: { title: 'Quiet', label: null, tag: 'row-2', url: '/', thread: null, category: 'terminal', silent: true },
}

/**
 * Chromium under Playwright denies the notification permission at the browser level, so `pushManager.subscribe` and
 * `showNotification` cannot run (headed included): the subscribe half is proven against a real push service by
 * `plugins/inbox/test/web-push.test.ts`. This test proves the settings section reports the honest device state, and runs
 * the app's own service worker: the `push` and `notificationclick` handlers execute in the registered worker with the
 * payloads a push service delivers, and the platform calls they make (showNotification, clients) are recorded.
 */
describe('Settings › Notifications: Web Push', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows the device’s push state, and the service worker turns a push payload into a notification',
      () =>
        Effect.gen(function* () {
          const jwk = yield* vapidJwk
          const project = yield* projectWithWebPush
          const { paths, open, pageErrors } = yield* openSession('[]', {
            devArgs: ['--project', project],
            // A project carries its settings only once trusted; NOTRECODE_TRUST_ALL is that grant for a scratch project.
            env: { NOTRECODE_SECRET_VAPID: JSON.stringify(jwk), NOTRECODE_TRUST_ALL: '1' },
          })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `push-${viewport.name}-${name}.png`)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Notifications')
            yield* seeAttached(page, '#push-toggle')
            yield* seeAttached(page, '[data-push-settings="off"]')
            // This browser refuses notifications, so the section says so and keeps the switch disabled: no silent no-op.
            yield* seeText(page, '#push-status', 'Notifications are blocked for this site')
            yield* Effect.promise(() => page.locator('#push-toggle[disabled]').waitFor({ state: 'attached' }))
            yield* shoot('01-blocked')
            yield* Effect.promise(() => page.close())
          }

          // One page, its service worker registered and controlling it.
          const page = yield* open(viewports[0] ?? { name: 'desktop', width: 1280, height: 800 })
          yield* Effect.promise(() => page.evaluate(() => navigator.serviceWorker.ready))
          yield* Effect.promise(() => page.reload())
          yield* Effect.promise(() => page.waitForFunction(() => navigator.serviceWorker.controller !== null))
          const worker = page.context().serviceWorkers()[0]
          assert.isDefined(worker, 'the app service worker is registered')
          if (worker === undefined) throw new Error('unreachable')

          // `push`: the worker shows what the payload names, with the tag that collapses a repeated row and silent honored.
          // The scripts run in the worker's own scope, where `registration` and `dispatchEvent` are its globals, so they
          // are evaluated as source rather than typed against this file's Node lib.
          for (const [name, payload] of Object.entries(payloads)) {
            const result = yield* Effect.promise(() =>
              worker.evaluate<{ shown: Array<{ title: string; options: unknown }>; handled: number }>(`(async () => {
                const payload = ${JSON.stringify(payload)}
                const pending = []
                const shown = []
                self.registration.showNotification = (title, options) => {
                  shown.push({ title, options })
                  return Promise.resolve()
                }
                const event = new Event('push')
                Object.defineProperty(event, 'waitUntil', { value: promise => pending.push(promise) })
                Object.defineProperty(event, 'data', { value: { json: () => payload } })
                self.dispatchEvent(event)
                await Promise.all(pending)
                return { shown, handled: pending.length }
              })()`),
            )
            assert.strictEqual(result.handled, 1, `${name}: the push handler waited on its work`)
            assert.deepStrictEqual(
              result.shown,
              [{ title: payload.title, options: { body: payload.label ?? '', tag: payload.tag, silent: payload.silent, data: { url: payload.url } } }],
              `${name}: the notification carries the title, the label (never a body), tag, silent flag and deep link`,
            )
          }

          // `notificationclick`: the notification is closed and its URL opened when no notrecode window is open. `clients` is
          // read-only in the worker scope, so the no-window case is defined over it (what a closed app looks like).
          const click = yield* Effect.promise(() =>
            worker.evaluate<{ closed: number; opened: Array<string> }>(`(async () => {
              const closed = []
              const opened = []
              Object.defineProperty(self, 'clients', {
                configurable: true,
                value: {
                  matchAll: () => Promise.resolve([]),
                  openWindow: async url => {
                    opened.push(url)
                    return null
                  },
                },
              })
              const event = new Event('notificationclick')
              const pending = []
              Object.defineProperty(event, 'waitUntil', { value: promise => pending.push(promise) })
              Object.defineProperty(event, 'notification', { value: { data: { url: '/threads/1' }, close: () => closed.push('x') } })
              self.dispatchEvent(event)
              await Promise.all(pending)
              return { closed: closed.length, opened }
            })()`),
          )
          assert.deepStrictEqual(click, { closed: 1, opened: ['/threads/1'] }, 'the click closes the notification and opens its thread')
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // One dev process, one Chromium: every wait is a DOM, worker or CDP signal.
      120_000,
    )
  })
})
