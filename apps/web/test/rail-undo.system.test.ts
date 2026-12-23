import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { platform, seeAttached, seeVisible, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The rail icon's menu removes a view from the strip (dogfood 2026-12-04 #13): the toast that follows names the view and
 * its Undo puts it back on the rail.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }

describe('rail undo', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'hiding a rail view leaves a toast whose Undo shows it again',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession('[]')
          const page = yield* open(desktop)
          yield* seeAttached(page, '#connection[data-status="connected"]')
          const usage = page.locator('[data-wb-rail="left"] [data-wb-rail-item]', { hasText: 'Usage' }).first()
          yield* Effect.promise(() => usage.waitFor({ timeout: 60_000 }))
          yield* Effect.promise(async () => {
            await usage.click({ button: 'right' })
            await page.locator('[data-tab-menu-item="rail:hide"]').click()
          })
          yield* seeVisible(page, '#rail-undo')
          assert.include(yield* Effect.promise(() => page.locator('#rail-undo').innerText()), 'Usage hidden from rail')
          assert.strictEqual(yield* Effect.promise(() => usage.count()), 0, 'hidden')
          yield* paths.shoot(page, 'dogfood-fixes/13-rail-undo-desktop.png')
          yield* Effect.promise(() => page.locator('[data-rail-undo]').click())
          yield* Effect.promise(() => usage.waitFor({ timeout: 10_000 }))
          yield* Effect.promise(() => page.locator('#rail-undo').waitFor({ state: 'detached', timeout: 10_000 }))
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
