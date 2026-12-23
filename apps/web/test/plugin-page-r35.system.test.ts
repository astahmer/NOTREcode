import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { openSettings, platform, seeAttached, settingsTab, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Owner round 35 (image 12): Policies' page opened on a facts table and a box of "700 admit contributions" and never said
 * what the plugin is for. On the real app its Overview leads with the catalog pitch and the numbered use cases, the facts
 * in a column beside them. `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/plugins-r35-policies-*.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 860 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

describe('web: a plugin page says what the plugin is for (r35)', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Policies opens on its pitch and its use cases, on desktop and phone',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession('[]')
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Plugins')
            yield* Effect.promise(() => page.locator('#plugin-list li[data-plugin="policies"] button[aria-label$=" details"]').click())
            yield* Effect.promise(() => page.locator('#plugin-open-panel').click())
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* seeAttached(page, '#plugin-panel[data-plugin="policies"] [data-plugin-use-case="0"]')
            const cases = yield* Effect.promise(() => page.locator('#plugin-panel [data-plugin-use-case]').count())
            assert.isAtLeast(cases, 3)
            yield* paths.shoot(page, `plugins-r35-policies-${viewport.name}-01-overview.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
