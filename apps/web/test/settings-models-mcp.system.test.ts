import type { Page } from '@playwright/test'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { openSettings, platform, seeText, seeVisible, settingsTab, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Settings › Models and Settings › MCP servers on the real app: the model catalog a fresh home reads (no account
 * connected, so no model to offer), then the server list of the same home (no server configured, so the empty state and
 * its Add server). One island each (`models-component.ts`, the mcp plugin's `ui/servers.ts`), and
 * screenshots under `apps/web/artifacts/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const script = JSON.stringify([{ text: ['Nothing to run here.'] }])

/** A read is done once its own loading line is gone; a failed read answers a line of its own instead. */
const settled = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).waitFor({ state: 'detached', timeout: 10_000 }))

describe('web: Settings › Models and MCP servers', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'reads the model catalog and the MCP server list of a fresh home, on desktop and phone',
      () =>
        Effect.gen(function* () {
          // No scripted model: a live install with no account, where Models is the guided empty state (owner round 18).
          const { paths, open, pageErrors } = yield* openLiveSession(script, { env: { NOTRECODE_SCRIPTED_MODEL: undefined } })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)

            yield* settingsTab(page, 'Models')
            yield* seeVisible(page, '#models-panel')
            yield* settled(page, '#models-panel [data-models-loading]')
            // A read that failed says so in `#models-error` with `role="alert"`; a read that worked keeps it plain.
            assert.deepStrictEqual(yield* Effect.promise(() => page.locator('#models-error[role="alert"]').count()), 0)
            yield* seeText(page, '#models-panel [data-models-no-account]', 'No AI account connected')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#models-panel [data-models-recommend]').count()), 0, 'no offline/default')
            yield* paths.shoot(page, `settings-models-${viewport.name}-01.png`)

            yield* settingsTab(page, 'MCP servers')
            yield* seeVisible(page, '#mcp-servers-panel')
            yield* settled(page, '#mcp-servers-panel [data-mcp-loading]')
            // A fresh home has no server configured: the empty state says so, and Add server adds one in place.
            yield* seeText(page, '#mcp-servers-panel [data-mcp-empty]', 'No MCP server yet')
            yield* seeVisible(page, '#mcp-servers-panel [data-action="add"]')
            yield* paths.shoot(page, `settings-mcp-${viewport.name}-01.png`)

            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
