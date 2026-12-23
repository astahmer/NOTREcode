import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { composerValue, platform, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Several New thread tabs at once, each its own draft (task 4, 2026-11-25): opening "New thread" while one is open made a
 * second tab instead of focusing the first. Sending from one creates its thread in that tab only; the other keeps its
 * draft and stays a new thread.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const script = JSON.stringify([{ text: ['Second tab answer.'] }])

const threadGroup = '[data-wb-group]:has([data-thread-panel])'
const composerIn = (panel: string) => `[data-wb-body="${panel}"] notre-composer-editor`

const openNewThreadTab = (page: Page) =>
  Effect.promise(async () => {
    const before = await page.locator(`${threadGroup} [data-wb-tab]`).count()
    await page.locator(`${threadGroup} [data-wb-menu]`).first().click()
    await page.locator('[data-wb-open-kind="thread"]').first().click()
    await page.locator(`${threadGroup} [data-wb-tab]`).nth(before).waitFor()
  })

const tabIds = (page: Page) =>
  Effect.promise(() => page.locator(`${threadGroup} [data-wb-tab]`).evaluateAll(tabs => tabs.map(tab => tab.getAttribute('data-wb-tab') ?? '')))

describe('several new thread tabs', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens independent New thread tabs and creates a thread from one of them',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(script)
          const page = yield* open(desktop)
          yield* Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))
          yield* openNewThreadTab(page)
          const [first, second] = yield* tabIds(page)
          assert.isDefined(first)
          assert.isDefined(second)
          if (first === undefined || second === undefined) return
          // The second tab is shown: draft in it, then switch to the first and draft there.
          yield* Effect.promise(() => page.locator(composerIn(second)).fill('Draft two'))
          yield* Effect.promise(() => page.locator(`[data-wb-tab="${first}"]`).click())
          yield* Effect.promise(() => page.locator(composerIn(first)).fill('Draft one'))
          yield* Effect.promise(() => page.locator(`[data-wb-tab="${second}"]`).click())
          assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator(composerIn(second)))), 'Draft two', 'each tab keeps its draft')
          yield* paths.shoot(page, 'desktop-new-thread-tabs-01-two-drafts.png')

          // Send from the second: its tab becomes the thread, the first is still a new thread with its draft.
          yield* Effect.promise(() => page.locator(composerIn(second)).press('Enter'))
          yield* Effect.promise(() => page.getByText('Second tab answer.').filter({ visible: true }).first().waitFor({ timeout: 0 }))
          yield* Effect.promise(() => page.locator(`[data-wb-tab="${second}"]`, { hasText: 'Draft two' }).waitFor({ timeout: 0 }))
          yield* Effect.promise(() => page.locator(`[data-wb-tab="${first}"]`).click())
          assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator(composerIn(first)))), 'Draft one')
          assert.strictEqual(yield* Effect.promise(() => page.locator(`[data-wb-tab="${first}"]`).innerText()), 'New thread')
          yield* paths.shoot(page, 'desktop-new-thread-tabs-02-one-created.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      liveTimeout,
    )
  })
})
