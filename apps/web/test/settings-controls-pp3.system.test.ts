import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem } from 'effect'
import { fill, openSettings, seeAttached, seeGone, settingsTab, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { LiveSession, LiveSessionLayer } from './fixtures/live-app.ts'

/**
 * PP3 (owner round 14 image 5): Settings › MCP servers drew its choices as empty selects, its group fields as raw keys
 * and its lists of words as "None / Add". On the real app, a fresh home: Caller writes is a segmented control reading
 * Default, Surface's fields read as words, a pick saves and reads back, and a word typed in the servers whose read tools are exposed becomes a token.
 *
 * Owner round 36 (images 10–12), on the same home: a search folds a plugin that is off under its name with Enable, and a
 * wide screen's section column has a filter of its own. General's compact About is measured in `settings-boxes.system.test.ts`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const dir = 'polish/pp3'

describe('Settings of a fresh home', () => {
  it.layer(LiveSessionLayer({ script: '[]' }), { excludeTestServices: true, timeout: '90 seconds' })(it => {
    it.effect(
      'a search folds a plugin that is off, and a wide section column filters, on desktop and phone',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* LiveSession
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'General')
            yield* seeAttached(page, '#general-about')
            yield* paths.shoot(page, `settings-r36-${viewport.name}-01-general.png`)

            yield* fill(page, '#config-search', 'secret vaults')
            yield* seeAttached(page, '[data-plugin-off="secret-vaults"]')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-plugin="secret-vaults"] li[data-key]').count()), 0)
            yield* paths.shoot(page, `settings-r36-${viewport.name}-02-search-off.png`)
            yield* fill(page, '#config-search', '')

            if (viewport.name === 'phone') {
              // A phone keeps the one search above the list: a second field over it would repeat it.
              yield* Effect.promise(() => page.locator('#settings-section-back').click())
              yield* seeAttached(page, '#settings-sections-island [data-settings-section="plugin:usage"]')
              assert.strictEqual(yield* Effect.promise(() => page.locator('#settings-sections-filter').count()), 0)
            } else {
              yield* fill(page, '#settings-sections-filter', 'usag')
              yield* seeAttached(page, '#settings-sections-island [data-settings-section="plugin:usage"]')
              yield* seeGone(page, '#settings-sections-island [data-settings-section="general"]')
              assert.isAtMost(yield* Effect.promise(() => page.locator('[data-settings-section]').count()), 3)
            }
            yield* paths.shoot(page, `settings-r36-${viewport.name}-03-section-filter.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      liveTimeout,
    )

    it.effect(
      'MCP servers: segmented choices, named fields and a token list save on the real app, on desktop and phone',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* LiveSession
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/${dir}`, { recursive: true })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'MCP servers')
            const dialog = page.getByRole('dialog')
            const writes = dialog.locator('[data-key="mcp.callerWrites"]')
            yield* Effect.promise(() => writes.waitFor({ timeout: 30_000 }))
            // Never an empty ▾: an unset choice of two is a segmented control with Default pressed.
            assert.deepStrictEqual(yield* Effect.promise(() => writes.locator('[data-setting-option]').allTextContents()), ['Default', 'Ask', 'Guards'])
            assert.strictEqual(yield* Effect.promise(() => writes.getByRole('button', { name: 'Default' }).getAttribute('aria-pressed')), 'true')

            yield* Effect.promise(() => writes.scrollIntoViewIfNeeded())
            yield* paths.shoot(page, `${dir}/settings-mcp-controls-${viewport.name}-00-caller-writes.png`)

            const surface = dialog.locator('[data-key="mcp.surface"]')
            yield* Effect.promise(() => surface.scrollIntoViewIfNeeded())
            assert.strictEqual(yield* Effect.promise(() => surface.locator('label[data-tip="maxTools"]').innerText()), 'Max tools')
            yield* paths.shoot(page, `${dir}/settings-mcp-controls-${viewport.name}-01.png`)

            // A pick saves the whole setting and the form reads it back.
            // Four choices with Progressive among them would wrap as segments: Mode is a select that reads Default.
            const mode = surface.locator('[data-select-field="setting-mcp-surface--mode"]')
            yield* Effect.promise(() => mode.click())
            yield* Effect.promise(() => page.locator('[data-select-option="setting-mcp-surface--mode"][data-value="flat"]').click())
            yield* Effect.promise(() => mode.filter({ hasText: 'Flat' }).waitFor({ timeout: 10_000 }))

            // A list with no known values takes typed words: Enter makes one a token and empties the field.
            const word = `server-${viewport.name}`
            const list = dialog.locator('[data-key="mcp.exposeReadToolsFrom"]')
            const entry = list.locator('input')
            yield* Effect.promise(() => entry.fill(word))
            yield* Effect.promise(() => entry.press('Enter'))
            yield* Effect.promise(() => list.locator(`[data-setting-token="${word}"]`).waitFor({ timeout: 10_000 }))
            assert.strictEqual(yield* Effect.promise(() => entry.inputValue()), '')
            yield* Effect.promise(() => surface.scrollIntoViewIfNeeded())
            yield* paths.shoot(page, `${dir}/settings-mcp-controls-${viewport.name}-02-edited.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      liveTimeout,
    )
  })
})
