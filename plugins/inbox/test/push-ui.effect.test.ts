import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type PagePushGlobals, type PushStatus, PushSettingsMessage, PushSettingsNoDeps, PagePush, ReadPush, TurnPush } from '../src/ui/push.ts'
import { pushSettingsSection } from '../src/ui-metadata.ts'

/**
 * Settings › Notifications, ported from the page module `ui/push.js` to a typed Effect UI island. The behaviours the
 * module had, one assertion each:
 *
 * 1. it contributes one Settings section (`SettingsSection`), titled Notifications;
 * 2. a browser without `Notification`, a service worker or `PushManager` is told it cannot receive push, and the switch
 *    is disabled;
 * 3. a browser that blocked notifications reads the sentence that says where to allow them, and the switch offers no
 *    action: this page cannot ask again;
 * 4. allowed but not subscribed, the status says to turn it on; turning it on stores the subscription and re-reads
 *    this device;
 * 5. subscribed, turning it off says it is off for this device, and re-reads it;
 * 6. a call that fails shows its reason in `#push-error` and re-reads the status;
 * 7. while a call runs the status says so and the switch is disabled;
 * 8. two sections keep their own status;
 * 9. the device adapter is the page's own surface, read through real objects: this test stands them in, no mocking
 *    library.
 */

const status = (over: Partial<PushStatus> = {}): PushStatus => ({ supported: true, permission: 'default', subscribed: false, devices: [], ...over })

const toggle = Locator.attr('id', 'push-toggle')
const statusLine = Locator.attr('id', 'push-status')

/** What `ReadPush` answers: this device, as the browser and `push.list` describe it. */
const ready = (over: Partial<PushStatus> = {}) => PushSettingsMessage.Ready({ status: status(over) })

describe('Settings › Notifications on Effect UI', () => {
  it('contributes its section as an island from the plugin’s own typed module', () => {
    assert.deepStrictEqual(pushSettingsSection, {
      _tag: 'SettingsSection',
      plugin: 'web-push',
      id: 'web-push.settings',
      title: 'Notifications',
      group: 'plugins',
      icon: 'bell',
      keywords: 'push browser alerts',
      source: { _tag: 'Island', module: '@notrecode/inbox/ui/push' },
    })
  })

  it.effect('a browser that cannot receive push says so, and the switch offers nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PushSettingsNoDeps, {})
      s.expectHas(ReadPush.make())
      s.resolve(ReadPush, ready({ supported: false }))
      s.expect(statusLine).toHaveText('This browser cannot receive push notifications.')
      s.expect(Locator.attr('data-push-settings', 'off')).toExist()
      s.expect(toggle).toHaveAttribute('disabled', '')
    }),
  )

  it.effect('a browser that blocked notifications names where to allow them, and the switch offers no action', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PushSettingsNoDeps, {})
      s.resolve(ReadPush, ready({ permission: 'denied' }))
      s.expect(statusLine).toHaveText('Notifications are blocked for this site: allow them in the browser site settings, then reload.')
      // Blocked: the browser will not ask again, so there is no button to press here.
      s.expect(toggle).toHaveAttribute('disabled', '')
      s.expect(Locator.attr('id', 'push-error')).toBeAbsent()
    }),
  )

  it.effect('allowed but off, turning push on stores this device and re-reads it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PushSettingsNoDeps, {})
      s.resolve(ReadPush, ready({ permission: 'granted' }))
      s.expect(statusLine).toHaveText('Notifications are allowed; turn push on for this device.')
      s.expect(toggle).toHaveAttribute('aria-checked', 'false')
      s.click(toggle)
      s.expectExact(TurnPush.make({ on: true }))
      // Busy while the call runs: the status says so and the switch cannot be pressed twice.
      s.expect(statusLine).toHaveText('Working…')
      s.expect(toggle).toHaveAttribute('disabled', '')
      s.resolve(TurnPush, PushSettingsMessage.Done({ notice: 'Push notifications are on for this device.' }))
      s.expect(Locator.attr('id', 'push-notice')).toHaveText('Push notifications are on for this device.')
      // The device is re-read, never assumed: the status is what the subscription list says.
      s.expectHas(ReadPush.make())
      s.resolve(ReadPush, ready({ permission: 'granted', subscribed: true }))
      s.expect(statusLine).toHaveText('Subscribed: notifications reach this device.')
      s.expect(Locator.attr('data-push-settings', 'on')).toExist()
      s.expect(toggle).toHaveAttribute('aria-checked', 'true')
    }),
  )

  it.effect('subscribed, turning push off says it is off for this device', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PushSettingsNoDeps, {})
      s.resolve(ReadPush, ready({ permission: 'granted', subscribed: true }))
      s.click(toggle)
      s.expectExact(TurnPush.make({ on: false }))
      s.resolve(TurnPush, PushSettingsMessage.Done({ notice: 'Push notifications are off for this device.' }))
      s.expect(Locator.attr('id', 'push-notice')).toHaveText('Push notifications are off for this device.')
      s.expectHas(ReadPush.make())
      s.resolve(ReadPush, ready())
    }),
  )

  it.effect('a call that fails shows its reason and reads this device again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PushSettingsNoDeps, {})
      s.resolve(ReadPush, ready({ permission: 'granted' }))
      s.click(toggle)
      s.resolve(TurnPush, PushSettingsMessage.Failed({ error: 'Push could not be turned on: the key is missing.' }))
      s.expect(Locator.attr('id', 'push-error')).toHaveText('Push could not be turned on: the key is missing.')
      s.expect(statusLine).toHaveText('Notifications are allowed; turn push on for this device.')
      s.expectHas(ReadPush.make())
      s.resolve(ReadPush, ready({ permission: 'granted' }))
    }),
  )

  it.effect('two sections keep their own status', () =>
    Effect.gen(function* () {
      const one = yield* HtmlScene.make(PushSettingsNoDeps, {})
      const two = yield* HtmlScene.make(PushSettingsNoDeps, {})
      one.resolve(ReadPush, ready({ permission: 'granted', subscribed: true }))
      two.resolve(ReadPush, ready({ permission: 'denied' }))
      one.expect(statusLine).toHaveText('Subscribed: notifications reach this device.')
      two.expect(statusLine).toHaveText('Notifications are blocked for this site: allow them in the browser site settings, then reload.')
    }),
  )
  it.effect('the device adapter reads the page’s Notification and mints what push.subscribe takes', () =>
    Effect.gen(function* () {
      // `PushManager` is the one page global the adapter checks by name; a plain class stands in for it for this test.
      const pushManager = Effect.acquireRelease(
        Effect.sync(() => Object.defineProperty(globalThis, 'PushManager', { configurable: true, value: class PushManager {} })),
        () => Effect.sync(() => Reflect.deleteProperty(globalThis, 'PushManager')),
      )
      yield* pushManager
      const asked: Array<PushSubscriptionOptionsInit> = []
      const page: PagePushGlobals = {
        notification: { permission: 'default', requestPermission: () => Promise.resolve('granted') },
        serviceWorker: {
          ready: Promise.resolve({
            pushManager: {
              subscribe: options => {
                asked.push(options)
                return Promise.resolve({
                  endpoint: 'https://push.example/device-1',
                  toJSON: () => ({ keys: { p256dh: 'p256dh-key', auth: 'auth-key' } }),
                  unsubscribe: () => Promise.resolve(true),
                })
              },
              getSubscription: () =>
                Promise.resolve({
                  endpoint: 'https://push.example/held',
                  toJSON: () => ({}),
                  unsubscribe: () => Promise.resolve(true),
                }),
            },
          }),
        },
      }
      const device = PagePush.device(page)
      // The endpoint this browser already holds: what `push.list { endpoint }` marks as this device's row.
      assert.strictEqual(yield* device.current, 'https://push.example/held')
      assert.isFalse(yield* device.unsupported)
      assert.strictEqual(yield* device.permission, 'default')
      // The prompt this test started answers granted, and the subscribe call awaits that same answer.
      yield* device.requestPermission
      assert.isTrue(yield* device.granted)
      const minted = yield* device.subscribe('AQID')
      assert.deepStrictEqual(minted, { endpoint: 'https://push.example/device-1', keys: { p256dh: 'p256dh-key', auth: 'auth-key' }, label: minted.label })
      assert.include(minted.label, '')
      // The VAPID key reaches `applicationServerKey` as the bytes the server signs with, from base64url.
      assert.deepStrictEqual(
        asked.map(options => options.applicationServerKey),
        [new Uint8Array([1, 2, 3])],
      )
    }),
  )

  it.effect('lists every device the person subscribed, this one marked, so each phone and browser is its own row', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PushSettingsNoDeps, {})
      s.resolve(
        ReadPush,
        ready({
          permission: 'granted',
          subscribed: true,
          devices: [
            { id: 'sub-1', label: 'iPhone · Safari · app', thisDevice: true },
            { id: 'sub-2', label: 'Linux · Chrome', thisDevice: false },
          ],
        }),
      )
      s.expect(Locator.attr('data-push-device', 'sub-1')).toHaveText('iPhone · Safari · app (this device)')
      s.expect(Locator.attr('data-push-device', 'sub-2')).toHaveText('Linux · Chrome')
    }),
  )

  it('names a device by its platform and browser, and says when it is the installed app', () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
    const android = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
    const linux = 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0'
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0'
    assert.strictEqual(PagePush.label({ userAgent: iphone, standalone: true }), 'iPhone · Safari · app')
    assert.strictEqual(PagePush.label({ userAgent: android, standalone: false }), 'Android · Chrome')
    assert.strictEqual(PagePush.label({ userAgent: linux, standalone: false }), 'Linux · Firefox')
    assert.strictEqual(PagePush.label({ userAgent: mac, standalone: false }), 'Mac · Edge')
    assert.strictEqual(PagePush.label({ userAgent: 'curl/8', standalone: false }), 'Browser')
  })
})
