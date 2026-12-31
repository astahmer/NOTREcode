import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { documentColumnClass, documentColumnFallback } from '@notrecode/web-plugin/document-column'
import { openSession, platform, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Preview tabs (VS Code) in the real app: a single click on a thread row opens it in the focused group's preview tab
 * (italic title); double-clicking the row keeps it, and the next single click gets a preview tab of its own. Three
 * threads are created through the running server; screenshots under `plugins/threads/artifacts/preview-tabs/` with
 * `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

const Created = Schema.Struct({ id: Schema.String })

const row = (page: Page, title: string) => page.locator('#threads [data-thread]').filter({ hasText: title }).first()

/** PW2. Wait for a resizable page in the same layout before checking the pane that holds the thread list. */
const expectThreadListToFillPane = (page: Page) =>
  Effect.promise(async () => {
    await page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').first().waitFor()
    await page.locator('[data-wb-center] [data-wb-new-tab]').first().click()
    await page.locator('[data-launcher-view="discover"]').click()

    const handle = '[data-part="column-handle"]'
    const discover = page.locator('[data-wb-center] [data-wb-body]').filter({ has: page.locator('#discover') })
    await discover.locator(`${handle}[data-drag="ready"]`).waitFor()
    assert.strictEqual(await discover.locator(`[${documentColumnFallback}]`).count(), 1, 'Discover gets one page column')

    const pane = page.locator('[data-wb-body]').filter({ has: page.locator('#threads') })
    await pane.locator('#threads').waitFor({ state: 'attached' })
    assert.strictEqual(await pane.count(), 1, 'one pane holds the thread list')
    assert.strictEqual(await pane.locator(`[${documentColumnFallback}], .${documentColumnClass}`).count(), 0, 'Threads has no page column')
    assert.strictEqual(await pane.locator(handle).count(), 0, 'Threads has no width handle')
  })

describe('web: preview tabs keep on double-click and preview the next single click', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'single clicks preview and replace, double-click keeps the tab and the next click previews beside it',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'preview-tabs'), { recursive: true })
          const { open, paths, pageErrors, invoke } = yield* openSession('[]', { devArgs: ['--project', project], artifacts: path.join(project, 'artifacts') })
          for (const title of ['Preview Alpha', 'Preview Beta', 'Preview Gamma']) {
            const { id } = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title, project }))
            yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: 'Preview note' }] })
          }
          const page = yield* open(desktop)
          const select = (title: string) => row(page, title).locator('button[id^="select-"]')
          yield* Effect.promise(() => page.locator('#threads [data-thread]').first().waitFor({ timeout: 30_000 }))

          // A single click previews row 1, then row 2 replaces it: one tab, italic, showing Beta.
          yield* Effect.promise(() => select('Preview Alpha').click())
          yield* Effect.promise(() => select('Preview Beta').click())
          yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-tab]', { hasText: 'Preview Beta' }).waitFor({ timeout: 5_000 }))
          const tabs = page.locator('[data-wb-center] [data-wb-tab]')
          assert.strictEqual(yield* Effect.promise(() => tabs.count()), 1, 'one preview tab holds both clicks')
          assert.isDefined(yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-tab][data-wb-preview]').first().getAttribute('data-wb-preview')))
          assert.strictEqual(
            yield* Effect.promise(() =>
              page
                .locator('[data-wb-center] [data-wb-tab]')
                .first()
                .evaluate(tab => getComputedStyle(tab).fontStyle),
            ),
            'italic',
            'the preview tab title is italic',
          )
          yield* paths.shoot(page, 'preview-tabs/desktop-01-preview.png')

          // Double-click keeps row 2's tab; clicking row 3 opens a separate preview tab beside it.
          yield* Effect.promise(() => select('Preview Beta').dblclick())
          yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-tab][data-wb-preview]').waitFor({ state: 'detached', timeout: 5_000 }))
          yield* Effect.promise(() => select('Preview Gamma').click())
          yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-tab]', { hasText: 'Preview Gamma' }).waitFor({ timeout: 5_000 }))
          assert.strictEqual(yield* Effect.promise(() => tabs.count()), 2, 'the kept tab stays and the preview is a second tab')
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-tab][data-wb-preview]').count()),
            1,
            'only the new tab is a preview',
          )
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-tab][data-wb-preview]').innerText()), 'Preview Gamma')
          yield* paths.shoot(page, 'preview-tabs/desktop-02-kept-and-preview.png')
          yield* expectThreadListToFillPane(page)
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: boots the dev server and Chromium, creates three threads and clicks their rows.
      180_000,
    )
  })
})
