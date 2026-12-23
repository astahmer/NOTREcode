import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { click, fill, openSettings, platform, seeAttached, seeText, settingsTab, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/**
 * Settings › Export and import on the running app (portability R5, VS Code's Profiles export and import): the parts to
 * export, the file and the share string an export offers, and the file it saved read back as an import preview that
 * writes nothing until Apply.
 */
describe('Settings > Export and import', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'exports the setup to a file and a share string, and previews that file as an import, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession('[]')
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `portable-${viewport.name}-${name}.png`)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Export and import')
            yield* seeAttached(page, '#portable-export')
            yield* shoot('01-section')

            yield* click(page, 'button', 'Export')
            yield* seeAttached(page, '#portable-download')
            yield* seeText(page, '#portable-export-summary', 'setting')
            yield* shoot('02-exported')
            const href = yield* Effect.promise(() => page.locator('#portable-download').getAttribute('href'))
            const json = decodeURIComponent((href ?? '').replace(/^data:application\/json;charset=utf-8,/u, ''))
            assert.include(json, '"format": "notrecode.config"')

            yield* fill(page, '#portable-import-text', json)
            yield* click(page, 'button', 'Preview')
            yield* seeText(page, '#portable-import-hint', 'Nothing was written')
            // Export saved the arrangement on screen under this browser's device first: it came along as the "Current layout" preset.
            yield* seeText(page, '#portable-preview', 'Current layout')
            assert.isTrue(yield* Effect.promise(() => page.locator('[data-portable-section="layouts"]').isChecked()), 'an included section is drawn ticked')
            yield* Effect.promise(() => page.locator('#portable-import-hint').scrollIntoViewIfNeeded())
            yield* shoot('03-preview')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
