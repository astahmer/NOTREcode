import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * Owner round 26 (item 2, r26-img1): a tab's tip sat over the strip, shifted onto the neighbouring tabs, and repeated
 * titles that read whole. VS Code's and Chrome's tab hovercards: under the tab, from its left edge, kept in the window,
 * and only while the title is cut (`data-tip-when="cut"`, `shell/tips.ts`).
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const script = JSON.stringify([{ text: ['Noted.'] }])
const long = 'Rework the release checklist so every plugin that changed since the last tag gets its own migration note and a link'

const strip = '[data-wb-center] [data-wb-strip]'
const tip = '[data-shell-tip]'

/** Each tab in the strip: its id and whether its title draws less than its text. */
const tabsOf = (page: Page) =>
  Effect.promise(() =>
    page.locator(`${strip} [data-wb-tab]`).evaluateAll(found =>
      found.map(tab => ({
        id: tab.getAttribute('data-wb-tab') ?? '',
        cut: [tab, ...tab.querySelectorAll('*')].some(node => node.scrollWidth > node.clientWidth),
      })),
    ),
  )

/** The page answered the keyboard's focus: whatever tip it shows is in place two frames later. */
const settled = (page: Page) => Effect.promise(() => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))))

/** Selects a tab, then gives it the keyboard's focus (Shift+Tab, Tab): a focused tab's tip shows at once or never. */
const focusTab = (page: Page, id: string) =>
  Effect.promise(async () => {
    await page.locator(`[data-wb-tab="${id}"]`).click()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await page.waitForFunction(id => document.activeElement?.getAttribute('data-wb-tab') === id, id)
  })

describe('web: tab tips', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a cut tab title shows its tip under the tab from its left edge; a title that fits shows none',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(script)
          const page = yield* open(desktop)
          yield* Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))
          yield* Effect.promise(() => page.locator('[data-wb-center] #message-draft').fill(long))
          yield* Effect.promise(() => page.locator('[data-wb-center] #message-draft').press('Enter'))
          yield* Effect.promise(() => page.getByText('Noted.').filter({ visible: true }).first().waitFor({ timeout: 0 }))
          // A second tab whose short title reads whole.
          yield* Effect.promise(() => page.locator(`${strip} [data-wb-new-tab]`).click())
          yield* Effect.promise(() => page.waitForFunction(selector => document.querySelectorAll(selector).length >= 2, `${strip} [data-wb-tab]`))
          const tabs = yield* tabsOf(page)
          const cut = tabs.find(tab => tab.cut)
          const whole = tabs.find(tab => !tab.cut)
          assert.isDefined(cut, `a tab whose title is cut: ${JSON.stringify(tabs)}`)
          assert.isDefined(whole, `a tab whose title reads whole: ${JSON.stringify(tabs)}`)
          if (cut === undefined || whole === undefined) return

          yield* focusTab(page, whole.id)
          yield* settled(page)
          assert.isFalse(yield* Effect.promise(() => page.locator(tip).isVisible()), 'a title that fits has no tip')

          yield* focusTab(page, cut.id)
          yield* Effect.promise(() => page.locator(tip).waitFor({ state: 'visible', timeout: 5_000 }))
          const words = yield* Effect.promise(() => page.locator(tip).textContent())
          assert.isTrue((words ?? '').startsWith('Rework the release checklist'), `the whole title: ${words}`)
          const anchor = yield* Effect.promise(() => page.locator(`[data-wb-tab="${cut.id}"]`).boundingBox())
          const bubble = yield* Effect.promise(() => page.locator(tip).boundingBox())
          assert.isNotNull(anchor)
          assert.isNotNull(bubble)
          if (anchor === null || bubble === null) return
          assert.isAtLeast(bubble.y, anchor.y + anchor.height, 'under the tab, never over the strip')
          assert.isAtMost(Math.abs(bubble.x - anchor.x), 1, 'from the tab’s left edge, not centred over its neighbours')
          assert.isAtMost(bubble.x + bubble.width, desktop.width, 'inside the window')

          // A pointer's hover shows the same tip in the same place.
          yield* Effect.promise(() => page.locator('[data-wb-center] #message-draft').click())
          yield* Effect.promise(() => page.locator(tip).waitFor({ state: 'hidden', timeout: 5_000 }))
          yield* Effect.promise(() => page.locator(`[data-wb-tab="${cut.id}"]`).hover())
          yield* Effect.promise(() => page.locator(tip).waitFor({ state: 'visible', timeout: 5_000 }))
          yield* paths.shoot(page, 'tabs/desktop-tab-tip-cut.png')
          yield* Effect.promise(() => page.locator(`[data-wb-tab="${whole.id}"]`).hover())
          yield* Effect.promise(() => page.locator(tip).waitFor({ state: 'hidden', timeout: 5_000 }))
          yield* paths.shoot(page, 'tabs/desktop-tab-tip-whole.png')

          const small = yield* open(phone)
          yield* Effect.promise(() => small.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))
          yield* paths.shoot(small, 'tabs/phone-tab-tip.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, one scripted turn and two Chromium pages.
      120_000,
    )
  })
})
