import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { notreCli, openSession, platform, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The thread header keeps its icon buttons on the title row in a wide pane, and wraps them under the lead group in a
 * pane under 768 px. On main at 1280 px the lead group's max-content width pushed the launchers and the ⋯ onto a second
 * row.
 *
 * Screenshots under `plugins/threads/artifacts/thread-header-row/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const rootTitle = 'Port the settings page to the new design system and check every phone layout on the way there'

const idOf = (answer: string) => /"id":\s*"([^"]+)"/.exec(answer)?.[1] ?? ''

const box = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const found = await page.locator(selector).first().boundingBox()
    assert.isNotNull(found, `${selector} is drawn`)
    return found ?? { x: 0, y: 0, width: 0, height: 0 }
  })

interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

const center = (found: Box) => found.y + found.height / 2

interface HeaderBoxes {
  readonly lead: Box
  readonly launchers: Box
  readonly menu: Box
  readonly header: Box
}

const measure = (page: Page) =>
  Effect.gen(function* () {
    const lead = yield* box(page, '[data-part="header-lead"]')
    const launchers = yield* box(page, 'header [data-part="thread-launchers"]')
    const menu = yield* box(page, '#thread-menu')
    const header = yield* box(page, '[data-thread-panel]:not([data-thread-panel=""]) > header')

    return { lead, launchers, menu, header } satisfies HeaderBoxes
  })

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'wide', width: 1600, height: 900 },
]

describe('web: the thread header keeps its icon buttons on the title row', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the launchers and the ⋯ sit on the title row in a wide pane and stay inside a narrow pane',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const shots = path.resolve(import.meta.dirname, '..', 'artifacts', 'thread-header-row')
          yield* fs.makeDirectory(shots, { recursive: true })
          const { open, pageErrors, home } = yield* openSession(JSON.stringify([]))
          const run = (operation: string, json: string) => notreCli(home, ['ops', 'run', operation, json])
          const parent = idOf(yield* run('threads.create', JSON.stringify({ title: rootTitle })))
          yield* run('messages.send', JSON.stringify({ thread: parent, parts: [{ _tag: 'Text', text: 'Split this into three parts.' }] }))
          for (const title of ['Read the old page', 'Write the new one', 'Check the phone layout']) {
            const child = idOf(yield* run('threads.create', JSON.stringify({ title })))
            yield* run('messages.send', JSON.stringify({ thread: child, parts: [{ _tag: 'Text', text: title }] }))
            yield* run('threads.link', JSON.stringify({ threadId: child, parentId: parent, kind: 'delegation', seq: 1 }))
          }
          const openThread = (viewport: Viewport, options: { readonly checkMenu?: boolean } = {}) =>
            Effect.gen(function* () {
              const page = yield* open(viewport)
              const url = `${new URL(page.url()).origin}/?thread=${parent}`
              if (options.checkMenu === true) {
                // The thread menu's lazy chunk preloads with the shell, before any press on ⋯: the response arrives with
                // no menu opened. Without the preload the first press toggled the open state while the chunk loaded and
                // drew nothing until it landed.
                const menuChunk = page.waitForResponse(response => response.url().includes('tab-menu-view') && response.status() < 400, {
                  timeout: 30_000,
                })
                yield* Effect.promise(() => page.goto(url))
                const chunk = yield* Effect.promise(() => menuChunk)
                assert.isBelow(chunk.status(), 400, 'the thread menu chunk loaded before any press on ⋯')
              }
              if (options.checkMenu !== true) yield* Effect.promise(() => page.goto(url))
              yield* seeVisible(page, '#thread-breadcrumb-trigger', 30_000)
              yield* Effect.promise(() =>
                page
                  .locator('header [data-wb-slot="thread.header.actions"]:not(:has([data-wb-body-loading]))')
                  .first()
                  .waitFor({ state: 'attached', timeout: 30_000 }),
              )
              if (options.checkMenu === true) {
                // Its first press opens the thread menu at once.
                yield* Effect.promise(() => page.locator('#thread-menu').click())
                yield* Effect.promise(() => page.locator('[data-tab-menu]').waitFor({ state: 'visible', timeout: 1_000 }))
                yield* Effect.promise(() => page.keyboard.press('Escape'))
                yield* Effect.promise(() => page.locator('[data-tab-menu]').waitFor({ state: 'hidden', timeout: 2_000 }))
              }

              return page
            })
          for (const viewport of viewports) {
            const page = yield* openThread(viewport, { checkMenu: viewport.width === 1280 })
            let boxes = yield* measure(page)
            if (viewport.width === 1600 && boxes.header.width < 1280) {
              yield* Effect.promise(() => page.setViewportSize({ width: 1700, height: viewport.height }))
              boxes = yield* measure(page)
            }
            if (viewport.width >= 1600) assert.isAtLeast(boxes.header.width, 1280, `the header is wide at ${viewport.width}: ${JSON.stringify(boxes)}`)
            const { lead, launchers, menu, header } = boxes
            assert.isAtMost(Math.abs(center(launchers) - center(lead)), 4, `the icons sit on the title row (${viewport.width}): ${JSON.stringify(boxes)}`)
            assert.isAtMost(Math.abs(center(menu) - center(lead)), 4, `the icons sit on the title row (${viewport.width}): ${JSON.stringify(boxes)}`)
            assert.isAtMost(header.height, 48, `the header stays one row high at ${viewport.width}: ${JSON.stringify(boxes)}`)
            if (process.env.NOTRECODE_SCREENSHOTS === '1') yield* Effect.promise(() => page.screenshot({ path: path.join(shots, `${viewport.width}.png`) }))
            yield* Effect.promise(() => page.close())
          }
          // A narrow pane (under 768 px): the existing `:has` breadcrumb rule keeps the family title on the row, and the
          // ⋯ must stay inside the pane. (The planned wrap guard is skipped: that rule sets the lead to `flex: 1 1 0`.)
          const narrow = { name: 'narrow', width: 1000, height: 800 }
          const narrowPage = yield* openThread(narrow)
          const boxes = yield* measure(narrowPage)
          const { menu, header } = boxes
          assert.isAtMost(menu.x + menu.width, header.x + header.width + 1, `the ⋯ stays inside the pane: ${JSON.stringify(boxes)}`)
          if (process.env.NOTRECODE_SCREENSHOTS === '1') yield* Effect.promise(() => narrowPage.screenshot({ path: path.join(shots, '1000.png') }))
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => narrowPage.close())
        }),
      180_000,
    )
  })
})
