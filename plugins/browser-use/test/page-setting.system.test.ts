import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { fill, notreCli, openSession, openSettings, phone, platform, seeAttached, settingsTab } from '@notrecode/web-plugin/testing'

describe('Browser use settings', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows the available access levels on desktop and phone',
      () =>
        Effect.gen(function* () {
          const { paths, open, home } = yield* openSession('[]', {
            env: { NOTRECODE_WEB_ENABLE: 'browser-use', NOTRECODE_WEB_OWNER: '1' },
            artifacts: `${import.meta.dirname}/../artifacts`,
          })
          for (const viewport of [{ name: 'desktop', width: 1280, height: 800 }, phone]) {
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'General')
            yield* seeAttached(page, '#config-count[aria-busy="false"]')
            yield* fill(page, '#config-search', 'browser use')
            const row = page.locator('li[data-key="browser-use.ownPage"]')
            yield* Effect.promise(() => row.scrollIntoViewIfNeeded({ timeout: 12_000 }))
            assert.isTrue(yield* Effect.promise(() => row.isVisible()))
            yield* paths.shoot(page, `page-access-after-${viewport.name}.png`)
          }
          yield* notreCli(home, ['config', 'set', 'browser-use.ownPage', 'everything'])
          const value = yield* notreCli(home, ['config', 'get', 'browser-use.ownPage'])
          assert.include(value, 'everything')
        }).pipe(Effect.scoped),
      // Both screen sizes share a scratch server.
      120_000,
    )
  })
})
