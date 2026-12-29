import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem } from 'effect'
import { fill, pairedTools, platform, seeAttached, seeText, type Viewport, webmcpBrowser } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Owner round 33 on the real page, desktop and phone: the bottom group's layout menu prints its keys, the
 * bottom panel's Hide control, named layouts saved and listed in the palette. That the menu stays inside the window is
 * measured in a browser (`answer-boxes.system.test.ts`).
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/dock-r33/*.png`.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const paletteRows = (page: Page, query: string, list = '#palette') =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.keyboard.press('ControlOrMeta+k'))
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', query)
    yield* seeText(page, list, 'Layout: Review')
  })

describe('web: owner round 33 dock fixes', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens the bottom group’s menu with its keys, and lists named layouts in the palette',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Hi.'] }]), { browserArgs: webmcpBrowser })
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
          yield* seeAttached(page, '[data-wb-menu-popover] [role="menu"]')
          const keysOf = (entry: string) =>
            Effect.promise(() => page.locator(`[data-wb-menu-popover] [role="menu"] ${entry}`).first().getAttribute('data-wb-keys'))
          assert.match((yield* keysOf('[data-wb-action="focus"]')) ?? '', /Z$/u, 'an entry prints its key')
          assert.match((yield* keysOf('[data-wb-preset="Write"]')) ?? '', /2$/u, 'a saved layout prints its number')
          yield* seeAttached(page, '[data-wb-preset="Write"][aria-checked="true"]')
          yield* paths.shoot(page, 'dock-r33/group-menu-desktop.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))

          yield* paletteRows(page, 'layout')
          yield* paths.shoot(page, 'dock-r33/palette-layouts-desktop.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))

          const small = yield* open(phone)
          yield* paletteRows(small, 'layout', '#palette-list')
          yield* paths.shoot(small, 'dock-r33/palette-layouts-phone.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
