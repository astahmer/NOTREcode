import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { platform, seeVisible, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Dogfood 2026-12-05 d-phone #12: the rail's + made a silent, unnamed "Folder" and stayed open. A desktop's New folder
 * now opens the new folder with its name field focused; a phone, which draws no rail to drop views into a folder, offers
 * none. Screenshots under `apps/web/artifacts/rail-new-folder/` with `NOTRECODE_SCREENSHOTS=1`.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const sheet = '[data-wb-rail-add-popover="left"]'

describe('web: New folder on the rail', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a desktop names the new folder at once; a phone offers no folder to make',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Done.'] }]))

          const wide = yield* open(desktop)
          yield* Effect.promise(() => wide.locator('[data-wb-rail-add="left"]').first().click())
          yield* seeVisible(wide, `${sheet} [data-wb-rail-new-folder]`, 30_000)
          yield* Effect.promise(() => wide.locator(`${sheet} [data-wb-rail-new-folder]`).click())
          yield* seeVisible(wide, '[data-wb-folder-name]', 10_000)
          yield* Effect.promise(() => wide.locator(sheet).waitFor({ state: 'hidden', timeout: 10_000 }))
          assert.isTrue(
            yield* Effect.promise(() => wide.evaluate(() => document.activeElement?.matches('[data-wb-folder-name]') === true)),
            'the name field takes the caret',
          )
          yield* paths.shoot(wide, 'rail-new-folder/desktop.png')

          const small = yield* open(phone)
          // A phone's views are its Search screen's tiles.
          yield* seeVisible(small, '#phone-nav-search', 30_000)
          yield* Effect.promise(() => small.locator('#phone-nav-search').tap())
          yield* seeVisible(small, '#search-screen [data-wb-tile="rail-organize"]', 30_000)
          assert.strictEqual(yield* Effect.promise(() => small.locator('#search-screen [data-wb-rail-new-folder]').count()), 0, 'no New folder on a phone')
          yield* paths.shoot(small, 'rail-new-folder/phone.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
