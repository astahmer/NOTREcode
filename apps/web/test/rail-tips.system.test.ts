import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { expect, type Page } from '@playwright/test'
import { notreCli, openMenu, openSession, platform, seeAttached, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * DSH's rail foot (owner round 4, r4-img3/4): 30 px icon controls, each named by a dark tip beside the rail on hover and
 * on keyboard focus, drawn in the top layer (`shell/tips.ts`). Since owner round 6 (item 2, r6-img3) the foot is the
 * `shell.rail-foot` slot under a hairline: the shell's own items (Install, theme, Settings, connection) and the plugins'
 * items between them by rank (the backlog's Board command, the inbox's Notifications bell island), each gone with its plugin.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const tip = '[data-shell-tip]'

/** The foot's items in the order they draw, with the ids their wrappers carry (`data-ui-item`). */
const footItems = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('[data-rail-foot] [data-ui-region="shell.rail-foot"] > [data-ui-item]')
      .evaluateAll(nodes => nodes.map(node => node.getAttribute('data-ui-item'))),
  )

/**
 * Hovers a foot control and reads the tip it shows. The foot sits at the rail's bottom, so the status bar arriving under
 * the page lifts it by a row, and a resting pointer then rests on the control below: the hover is taken again, as a
 * person's would, until the tip names a control the pointer still sits on.
 */
const tipOf = (page: Page, selector: string) =>
  Effect.promise(async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await page.mouse.move(640, 400)
      await page.locator(tip).waitFor({ state: 'hidden', timeout: 5_000 })
      await page.locator(selector).hover()
      await page.locator(tip).waitFor({ state: 'visible', timeout: 5_000 })
      const named = await page.locator(selector).evaluate(element => element.matches(':hover'))
      if (named) return page.locator(tip).textContent()
    }
    return page.locator(tip).textContent()
  })

describe('web: the rail foot tips', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'names each icon in a tip beside the rail, on hover and on keyboard focus',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession('[]')
          const page = yield* open(desktop)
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
      // Justified: one dev process and Chromium.
      60_000,
    )

    it.effect(
      'is a slot: the backlog and inbox launchers draw by rank under a hairline while their plugins are on, and none while off',
      () =>
        Effect.gen(function* () {
          const { open, home, paths, pageErrors } = yield* openSession('[]')
          // Off: the backlog is off on a fresh home, and the inbox is turned off here. Neither contributes a button.
          yield* notreCli(home, ['plugins', 'disable', 'inbox'])
          const off = yield* open(desktop)
          yield* seeAttached(off, '[data-plugins="loaded"] [data-rail-foot] #open-settings')
          assert.strictEqual(yield* Effect.promise(() => off.locator('#open-board, #open-notifications').count()), 0, 'no launcher while its plugin is off')
          yield* Effect.promise(() => off.close())

          yield* notreCli(home, ['plugins', 'enable', 'backlog'])
          yield* notreCli(home, ['plugins', 'enable', 'inbox'])
          const page = yield* open(desktop)
          yield* seeAttached(page, '[data-rail-foot] #open-board')
          yield* seeAttached(page, '[data-rail-foot] #open-notifications')
          const order = (yield* footItems(page)).filter(
            id => id === 'open-board' || id === 'open-notifications' || id === 'core:theme' || id === 'core:settings',
          )
          assert.deepStrictEqual(order, ['open-board', 'open-notifications', 'core:theme', 'core:settings'], 'the launchers by rank, before the shell’s own')
          // DSH's hairline over the foot, and every control the same 30 px square.
          const foot = yield* Effect.promise(() => page.locator('[data-rail-foot]').evaluate(node => getComputedStyle(node).borderTopWidth))
          assert.strictEqual(foot, '1px', 'a hairline above the foot')
          for (const id of ['#open-board', '#open-notifications', '#open-settings']) {
            const box = yield* Effect.promise(() => page.locator(id).boundingBox())
            assert.strictEqual(Math.round(box?.width ?? 0), 30, `${id} is a 30 px control`)
          }
          assert.strictEqual(yield* tipOf(page, '#open-board'), 'Board')
          assert.strictEqual(yield* tipOf(page, '#open-notifications'), 'Notifications')
          yield* paths.shoot(page, 'rail-foot/rail-foot-desktop.png')
          // A press runs the plugin's command: the board opens as a panel.
          yield* Effect.promise(() => page.locator('#open-board').click())
          yield* seeVisible(page, '#backlog')
          yield* Effect.promise(() => page.close())

          // A phone draws no rail: the same items are the More sheet's rows, in words. Notifications is the bottom bar's
          // Inbox, so the sheet does not list it twice (`chrome.ts`, visual council round 3).
          const small = yield* open(phone)
          yield* openMenu(small, phone)
          yield* seeVisible(small, '#sidebar #open-board')
          yield* seeVisible(small, '#phone-nav-inbox')
          assert.isFalse(yield* Effect.promise(() => small.locator('#sidebar #open-notifications').isVisible()), 'the bar holds the inbox')
          const rows = yield* Effect.promise(() =>
            small
              .locator('#sidebar #open-board, #sidebar #open-settings')
              .evaluateAll(nodes => nodes.map(node => ({ id: node.id, words: node.textContent, height: node.getBoundingClientRect().height }))),
          )
          assert.deepStrictEqual(
            rows.map(row => [row.id, row.words]),
            [
              ['open-board', 'Board'],
              ['open-settings', 'Settings'],
            ],
          )
          for (const row of rows) assert.isAtLeast(row.height, 44, `${row.id} is a 44 px row under a finger`)
          yield* paths.shoot(small, 'rail-foot/rail-foot-phone.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, three CLI calls and three Chromium pages.
      120_000,
    )

    it.effect(
      'the link before the QR copies this server’s URL for agents, a tip on a wide screen and a row in the phone’s menu',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession('[]')
          const page = yield* open(desktop)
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
          // The QR beside it opens dshfiles' popover with the code drawn inline.
          yield* Effect.promise(() => page.locator('#pair-phone').click())
          yield* seeVisible(page, '[data-pair-phone="popover"] [data-pair-phone="qr"]', 15_000)
          yield* paths.shoot(page, 'rail-foot/rail-foot-qr-popover-desktop.png')
          yield* Effect.promise(() => page.close())

          const small = yield* open(phone)
          yield* openMenu(small, phone)
          yield* seeVisible(small, '#sidebar #copy-url')
          assert.strictEqual(yield* Effect.promise(() => small.locator('#sidebar #copy-url').textContent()), 'Copy the NOTREcode URL')
          yield* paths.shoot(small, 'rail-foot/rail-foot-link-phone.png')
          yield* Effect.promise(() => small.locator('#sidebar #pair-phone').click())
          yield* seeVisible(small, '[data-pair-phone="popover"] [data-pair-phone="qr"]', 15_000)
          yield* paths.shoot(small, 'rail-foot/rail-foot-qr-popover-phone.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and two Chromium pages.
      90_000,
    )
  })
})
