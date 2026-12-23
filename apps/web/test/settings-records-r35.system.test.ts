import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem } from 'effect'
import { fill, openSettings, platform, seeAttached, seeText, settingsTab, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Owner round 35 (images 16, 17, 19): Settings drew a map as `entry1` plus a switch or a red refusal, and a list of
 * objects (`server.tokens`) as cards inside cards. On the real app: a map is key → value rows with a Key, Value and Add
 * row that saves once both are typed, and each server token is one folded row named by its secret.
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/polish/r35-records/*.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const dir = 'polish/r35-records'

const row = (key: string) => `li[data-key="${key}"]`

const showRow = (page: Page, query: string, key: string) =>
  Effect.gen(function* () {
    yield* fill(page, '#config-search', query)
    yield* seeAttached(page, row(key))
    yield* Effect.promise(() => page.locator(row(key)).scrollIntoViewIfNeeded())
  })

describe('Settings record and object-list editors (r35)', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a map adds an entry from its Key and Value row, and server tokens are folded rows, on desktop and phone',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession('[]')
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/${dir}`, { recursive: true })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'General')

            yield* showRow(page, 'aliases', 'cli.aliases')
            const aliasesRow = page.locator(row('cli.aliases'))
            assert.strictEqual(yield* Effect.promise(() => aliasesRow.locator('[role="switch"]').count()), 0)
            assert.strictEqual(yield* Effect.promise(() => aliasesRow.locator('button[data-setting-add]').isDisabled()), true)
            yield* paths.shoot(page, `${dir}/${viewport.name}-01-aliases.png`)

            const alias = `GH_${viewport.name.toUpperCase()}`
            yield* showRow(page, 'secrets', 'secrets')
            yield* fill(page, '#setting-secrets---new--key', alias)
            yield* fill(page, '#setting-secrets---new--value', `${alias}_TOKEN`)
            yield* Effect.promise(() => page.locator('#setting-secrets---new--value').press('Enter'))
            yield* seeText(page, '#config-notice', 'Saved secrets')
            yield* seeAttached(page, `[data-setting-entry-key="secrets/${alias}"]`)
            yield* paths.shoot(page, `${dir}/${viewport.name}-02-secrets-added.png`)

            yield* showRow(page, 'tokens', 'server.tokens')
            const first = page.locator('[data-setting-item="server.tokens/0"]')
            yield* Effect.promise(() => first.waitFor({ timeout: 10_000 }))
            assert.notStrictEqual(yield* Effect.promise(() => page.locator('[data-setting-item-title="server.tokens/0"]').innerText()), '')
            yield* paths.shoot(page, `${dir}/${viewport.name}-03-tokens.png`)
            yield* Effect.promise(() => first.locator('summary').first().click())
            yield* paths.shoot(page, `${dir}/${viewport.name}-04-token-open.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
