import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem } from 'effect'
import { fill, openSession, pairedTools, platform, seeAttached, seeText, type Viewport, webmcpBrowser } from '@notrecode/web-testing'

/**
 * Owner round 33 on the real page, desktop and phone: a layout menu opened at the bottom of the window stays inside it
 * and prints its keys, the bottom panel's Hide control, named layouts saved and listed in the palette.
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/dock-r33/*.png`.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/** The open layout menu's box against the window, once its popover placed it. */
const placedMenu = (page: Page) =>
  Effect.promise(async () => {
    await page.locator('[data-wb-menu-popover] [role="menu"]').first().waitFor({ timeout: 10_000 })
    return page.evaluate(() => {
      const menu = document.querySelector('[data-wb-menu-popover] [role="menu"]')
      const box = menu?.getBoundingClientRect()
      return {
        top: box?.top ?? -1,
        bottom: box?.bottom ?? Infinity,
        height: window.innerHeight,
        keys: menu?.querySelector('[data-wb-keys]')?.getAttribute('data-wb-keys') ?? '',
      }
    })
  })

const paletteRows = (page: Page, query: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.keyboard.press('ControlOrMeta+k'))
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', query)
    yield* seeText(page, '#palette', 'Layout: Review')
  })

describe('web: owner round 33 dock fixes', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'places the bottom group’s menu inside the window with its keys, and lists named layouts in the palette',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Hi.'] }]), { browserArgs: webmcpBrowser })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/dock-r33`, { recursive: true })
          const page = yield* open(desktop)
          const { call } = yield* pairedTools(page, desktop)
          yield* call('page.layout.open', { kind: 'usage', to: { _tag: 'Bottom', index: 0 } })
          yield* call('page.layout.open', { kind: 'traces', to: { _tag: 'Bottom', index: 1 } })
          yield* call('page.layout.preset.save', { name: 'Review' })
          yield* call('page.layout.preset.save', { name: 'Write' })
          yield* seeAttached(page, '[data-wb-bottom] [data-wb-bottom-hide][aria-label="Hide the bottom panel"]')

          yield* Effect.promise(() => page.locator('[data-wb-bottom] [data-wb-menu]').first().click())
          const menu = yield* placedMenu(page)
          assert.isAtLeast(menu.top, 0, 'the menu starts above the window')
          assert.isAtMost(menu.bottom, menu.height, 'the menu runs past the window’s bottom edge')
          assert.notStrictEqual(menu.keys, '', 'the menu names no key')
          yield* seeAttached(page, '[data-wb-preset="Write"][aria-current="true"]')
          yield* paths.shoot(page, 'dock-r33/group-menu-desktop.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))

          yield* paletteRows(page, 'layout')
          yield* paths.shoot(page, 'dock-r33/palette-layouts-desktop.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))

          const small = yield* open(phone)
          yield* paletteRows(small, 'layout')
          yield* paths.shoot(small, 'dock-r33/palette-layouts-phone.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium with WebMCP, a pairing and two viewports.
      180_000,
    )
  })
})
