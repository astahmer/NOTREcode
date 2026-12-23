import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { notreCli, openSettings, platform, seeAttached, settingsTab, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Owner round 35 (image 20): Traces was raw "op x" lines under a bare Run id field. On the real app it is a table (kind
 * and name, a duration bar, spans, failures) with its filters above, and By operation sums the repeats of one read into
 * one row. `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/traces-r35-*.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

describe('web: the Traces list (r35)', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the list is a table with its filters above, and By operation groups the repeats, on desktop and phone',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, home } = yield* openLiveSession('[]')
          yield* notreCli(home, ['plugins', 'enable', 'tracing'])
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Traces')
            yield* seeAttached(page, '#traces-list li:first-child [data-trace]')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#inspect-run').count()), 0)
            yield* paths.shoot(page, `traces-r35-${viewport.name}-01-list.png`)
            yield* Effect.promise(() => page.locator('[data-traces-group="operations"]').click())
            yield* seeAttached(page, '#traces-groups li:first-child [data-trace-group]')
            yield* paths.shoot(page, `traces-r35-${viewport.name}-02-by-operation.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
