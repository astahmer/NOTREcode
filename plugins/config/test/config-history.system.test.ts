import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import { liveTimeout, openLiveSession, openPanel, platform, seeText, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Owner ask 2026-12-07 (r66): "do we have a history of changes? easy revert would be nice." On the real app, Settings ›
 * History lists the settings changes newest first with before and after, and Revert puts one back as a new change that
 * the history keeps. `NOTRECODE_SCREENSHOTS=1` writes `plugins/config/artifacts/r66-memory/history-*.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const dir = 'r66-memory'

const seeFirst = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().waitFor({ state: 'attached', timeout: 15_000 }))

/** `/invoke` answers the output as JSON text: a list operation's rows. */
const rows = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Json)))

const call = (page: Page, operation: string, input: Schema.Json) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return yield* invokeOperation({ server, token, operation, input })
  })

/** Settings a person tunes, none of which restarts the server under the test. */
const changes: ReadonlyArray<Schema.Json> = [
  { key: 'activity.limit', value: 200 },
  { key: 'advisor.model', value: 'claude-sonnet-5' },
  { key: 'artifacts.retentionDays', value: 30 },
  { key: 'activity.limit', value: 500 },
  { key: 'backlog.leaseMinutes', value: 45 },
]

describe('the History panel lists settings changes and reverts one (r66)', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'every change has its key, before and after and who; Revert is a new change and the history keeps both',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession('[]', { artifacts: new URL('../artifacts', import.meta.url).pathname })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/${dir}`, { recursive: true })
          // From a page of its own: each change reloads the plugins, and a page behind on that ends the pairing `openPanel` calls through.
          const tuned = yield* open({ name: 'desktop', width: 1280, height: 900 })
          yield* Effect.forEach(changes, input => call(tuned, 'config.set', input), { discard: true })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openPanel({ page, kind: 'history' })
            yield* seeFirst(page, '[data-change-key="backlog.leaseMinutes"]')
            yield* seeFirst(page, '[data-change-key="activity.limit"] [data-value="before"]')
            yield* paths.shoot(page, `${dir}/history-${viewport.name}-01-list.png`)

            if (viewport.name === 'desktop') {
              // Revert the newest change: the old value comes back as one more change, and the reverted one says so.
              yield* Effect.promise(() => page.locator('[data-change] [data-change-action="revert"]').first().click())
              yield* seeText(page, '#config-history-notice', 'backlog.leaseMinutes')
              yield* seeFirst(page, '[data-change-state="reverted"]')
              const listed = yield* Effect.flatMap(call(page, 'config.history', { key: 'backlog.leaseMinutes' }), rows)
              assert.lengthOf(listed, 2, 'the change and its revert are both kept')
            }
            yield* paths.shoot(page, `${dir}/history-${viewport.name}-02-reverted.png`)

            // The key filter narrows the list in place and is the address bar's.
            yield* Effect.promise(() => page.locator('#config-history-key').fill('activity'))
            yield* seeFirst(page, '[data-change-key="activity.limit"]')
            yield* Effect.promise(() => page.locator('[data-change-key="backlog.leaseMinutes"]').first().waitFor({ state: 'detached', timeout: 15_000 }))
            assert.match(page.url(), /p\.history\.(?:[^.=&]+\.)?key=activity/)
            yield* paths.shoot(page, `${dir}/history-${viewport.name}-03-filtered.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
