import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, openRowMenu, openSession, openThreads, platform, press, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A thread row at 390 px (visual council r3, plans/17 FT1): a seat read the row's ✓ and ⋯ as about 24 px, under a thumb's
 * 44, and saw the second line ("app", a machine's name) start under the state glyph while the title starts after it, so two
 * kinds of row read as two components. Measured 2026-12-11: both icons were already 44 × 44 on a phone (the list's
 * phoneTargets), which this guards; the second line now starts at the title's left edge (it started 22 px left of it).
 * Since the sidebar redesign (2026-12-17) a row is one line by default; the second line (`row-detail`, regular density
 * from the View menu) says what a run asks or does, so a failed turn's row carries it here.
 */
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }

const Created = Schema.Struct({ id: Schema.String })

/** One thread in a folder, with one message so it is a row and not a draft, through the app's own operations. */
const seed = (page: Page, project: string) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    const created = yield* invokeOperation({ server, token, operation: 'threads.create', input: { title: 'Measure the row', project } }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Created))),
    )
    yield* invokeOperation({ server, token, operation: 'messages.send', input: { thread: created.id, parts: [{ _tag: 'Text', text: 'Measure the row' }] } })

    return created.id
  })

const boxOf = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const box = await page.locator(selector).first().boundingBox()
    assert.isNotNull(box, `${selector} is drawn`)
    return box ?? { x: 0, y: 0, width: 0, height: 0 }
  })

/** Where a line's text starts: its box's left edge past its padding (the second line indents itself with padding). */
const textStartOf = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .evaluate(element => element.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(element).paddingLeft)),
  )

describe('a thread row on a phone', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws no ✓ or ⋯ on the row, opens its menu on a long press, and starts a regular row’s second line at the title',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-row-targets-' }), 'app')
          yield* fs.makeDirectory(project, { recursive: true })
          // A thread whose turn fails outright: its row is the one with a second line to measure. The other row is only seeded
          // (a message, no turn), as before. Every entry fails and none answers any conversation: a side call on the same
          // conversation (its title) may take an entry first, and must not leave an answer for the turn itself.
          const { paths, open, pageErrors } = yield* openSession(
            JSON.stringify(Array.from({ length: 4 }, () => ({ match: 'Break the row', fail: 'invalid-request' }))),
          )
          const page = yield* open(phone)
          yield* Effect.promise(() => page.locator('[data-wb-root][data-phone]').waitFor({ timeout: 0 }))
          yield* fill(page, '#message-draft', 'Break the row')
          yield* press(page, '#message-draft', 'Enter')
          // The run ended failed before the reload, so the list's facts already say so.
          yield* Effect.promise(() => page.locator('#run-state[data-state="failed"]').waitFor({ state: 'attached', timeout: 60_000 }))
          const id = yield* seed(page, project)
          // Regular density (the View menu's Compact rows off), kept on this device as the menu keeps it.
          yield* Effect.promise(() =>
            page.evaluate(() =>
              localStorage.setItem('notrecode.thread-list.display', JSON.stringify({ dense: false, modelNames: false, expandSubagents: true })),
            ),
          )
          yield* Effect.promise(() => page.reload())
          yield* Effect.promise(() => page.locator('[data-wb-root][data-phone]').waitFor({ timeout: 0 }))
          yield* openThreads(page, phone)
          const row = `#threads [data-thread="${id}"]`
          const failedRow = '#threads li[data-thread]:has-text("Break the row")'
          yield* seeVisible(page, `${row} [data-part="row-title"]`, 30_000)
          yield* seeVisible(page, `${failedRow} [data-part="row-detail"]`, 30_000)

          // No ✓ and no ⋯ drawn on a phone's row (visual council rounds 2 and 7): a long press opens the row's menu, which
          // holds Done first. The ⋯ stays in the row, unseen, for a screen reader.
          assert.isFalse(yield* Effect.promise(() => page.locator(`[data-row-done="${id}"]`).isVisible()), 'no ✓ on a phone row')
          assert.isFalse(yield* Effect.promise(() => page.locator(`[data-row-actions="${id}"] > span`).isVisible()), 'no ⋯ on a phone row')
          yield* openRowMenu(page, page.locator(row))
          yield* seeVisible(page, '#thread-row-menu [data-row-menu-item="done"]')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          const rowBox = yield* boxOf(page, row)
          assert.isBelow(Math.round(rowBox.height), 64, 'the row keeps its height')

          const title = yield* textStartOf(page, `${failedRow} [data-part="row-title"]`)
          const second = yield* textStartOf(page, `${failedRow} [data-part="row-detail"]`)
          assert.approximately(second, title, 1, 'the second line starts at the title, not under the glyph')
          yield* paths.shoot(page, 'thread-row-targets-phone.png')

          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, one reload at 390 px.
      180_000,
    )

    // Owner 2026-12-15: the two-line rows read loose next to DSH's compact density (40 px for its two lines). The redesign
    // (2026-12-17) made compact the default: one 32 px line, no second line.
    it.effect(
      'keeps a compact row to one 32 px line on a desktop',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-row-density-' }), 'app')
          yield* fs.makeDirectory(project, { recursive: true })
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const page = yield* open(desktop)
          const id = yield* seed(page, project)
          yield* Effect.promise(() => page.reload())
          yield* openThreads(page, desktop)
          const row = `#threads [data-thread="${id}"]`
          yield* seeVisible(page, `${row} [data-part="row-title"]`, 30_000)

          const rowBox = yield* boxOf(page, row)
          assert.isAtMost(Math.round(rowBox.height), 32, `a compact row is at most 32 px tall (was ${rowBox.height})`)
          assert.strictEqual(yield* Effect.promise(() => page.locator(`${row} [data-part="row-detail"]`).count()), 0, 'a compact row draws no second line')
          yield* paths.shoot(page, 'thread-row-density-desktop.png')

          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, one reload at 1280 px.
      180_000,
    )
  })
})
