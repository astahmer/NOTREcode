import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { expect } from '@playwright/test'
import { openMenu, openSession, platform, seeAttached, seeVisible } from '@notrecode/web-plugin/testing'
import { coldLoad, desktop, footItems, phone, tip, tipOf } from './rail-foot.ts'

/**
 * DSH's rail foot (owner round 4, r4-img3/4): 30 px icon controls, each named by a dark tip beside the rail on hover and
 * on keyboard focus, drawn in the top layer (`shell/tips.ts`). Since owner round 6 (item 2, r6-img3) the foot is the
 * `shell.rail-foot` slot under a hairline: the shell's own items (Install, theme, Settings, connection) and the plugins'
 * items between them by rank (the backlog's Board command, the inbox's Notifications bell island), each gone with its plugin.
 */

describe('web: the rail foot tips', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'names each icon in a tip beside the rail, on hover and on keyboard focus',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession('[]', { artifacts: new URL('../artifacts', import.meta.url).pathname })
          const page = yield* open(desktop, coldLoad)
          yield* seeAttached(page, '#open-settings')
          const button = yield* Effect.promise(() => page.locator('#open-settings').boundingBox())
          assert.strictEqual(Math.round(button?.width ?? 0), 30, 'DSH-sized: a 30 px control, not the 36 px icon button')
          // A booting page redraws the rail under a resting pointer, and each redraw restarts the tip's hover delay: the
          // pointer leaves and comes back until the page has settled, as a person's would.
          yield* Effect.promise(async () => {
            for (let attempt = 0; attempt < 5; attempt += 1) {
              await page.mouse.move(640, 400)
              await page.locator('#open-settings').hover()
              if (
                await page
                  .locator(tip)
                  .waitFor({ state: 'visible', timeout: 2_000 })
                  .then(
                    () => true,
                    () => false,
                  )
              )
                return
            }
            await page.locator(tip).waitFor({ state: 'visible', timeout: 2_000 })
          })
          assert.strictEqual(yield* Effect.promise(() => page.locator(tip).textContent()), 'Settings (G then S)')
          const box = yield* Effect.promise(() => page.locator(tip).boundingBox())
          assert.isAtLeast(box?.x ?? 0, (button?.x ?? 0) + (button?.width ?? 0), 'the tip sits right of the rail')
          yield* paths.shoot(page, 'web-thread-ux/rail-tip-desktop.png')
          // Leaving hides it; a keyboard's focus shows it again at once.
          yield* Effect.promise(() => page.mouse.move(640, 400))
          yield* Effect.promise(() => page.locator(tip).waitFor({ state: 'hidden', timeout: 5_000 }))
          yield* Effect.promise(() => page.locator('#open-settings').focus())
          yield* Effect.promise(() => page.keyboard.press('Shift+Tab'))
          yield* Effect.promise(() => page.keyboard.press('Tab'))
          yield* Effect.promise(() => page.locator(tip).waitFor({ state: 'visible', timeout: 5_000 }))
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium. Its first load waits out a cold dev server.
      120_000,
    )

    it.effect(
      'the link before the QR copies this server’s URL for agents, a tip on a wide screen and a row in the phone’s menu',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession('[]', { artifacts: new URL('../artifacts', import.meta.url).pathname })
          const page = yield* open(desktop, coldLoad)
          yield* Effect.promise(() => page.context().grantPermissions(['clipboard-read', 'clipboard-write']))
          yield* seeAttached(page, '[data-plugins="loaded"] [data-rail-foot] #copy-url')
          const order = (yield* footItems(page)).filter(id => id === 'copy-url' || id === 'pair-phone' || id === 'core:settings')
          assert.deepStrictEqual(order, ['copy-url', 'pair-phone', 'core:settings'], 'DSH’s order: link, QR, settings')
          assert.strictEqual(yield* tipOf(page, '#copy-url'), 'Copy the NOTREcode URL')
          yield* paths.shoot(page, 'rail-foot/rail-foot-link-desktop.png')
          yield* Effect.promise(() => page.locator('#copy-url').click())
          // runtime.info's server.url: the kernel server's address, which an agent on this machine reaches.
          yield* Effect.promise(() =>
            expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 10_000 }).toMatch(/^https?:\/\/[^/\s]+$/u),
          )
          // Owner round 35 #2: dshfiles' check in place of the link for 1.5 s, then the link again.
          yield* seeAttached(page, '#copy-url[data-copy-url="copied"]')
          yield* paths.shoot(page, 'rail-foot/rail-foot-link-copied-desktop.png')
          yield* seeAttached(page, '#copy-url[data-copy-url="idle"]')
          // The QR beside it opens dshfiles' popover. No phone reaches a test's loopback server, so it draws no code here;
          // what it draws is web-auth's own tests' (`pair-phone-ui.effect.test.ts`).
          yield* Effect.promise(() => page.locator('#pair-phone').click())
          yield* seeVisible(page, '[data-pair-phone="popover"]', 15_000)
          yield* paths.shoot(page, 'rail-foot/rail-foot-qr-popover-desktop.png')
          yield* Effect.promise(() => page.close())

          const small = yield* open(phone)
          yield* openMenu(small, phone)
          yield* seeVisible(small, '#search-screen #copy-url')
          assert.strictEqual(yield* Effect.promise(() => small.locator('#search-screen #copy-url').textContent()), 'Copy the NOTREcode URL')
          yield* paths.shoot(small, 'rail-foot/rail-foot-link-phone.png')
          yield* Effect.promise(() => small.locator('#search-screen #pair-phone').click())
          yield* seeVisible(small, '[data-pair-phone="popover"]', 15_000)
          yield* paths.shoot(small, 'rail-foot/rail-foot-qr-popover-phone.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and two Chromium pages. Its first load waits out a cold dev server.
      150_000,
    )
  })
})
