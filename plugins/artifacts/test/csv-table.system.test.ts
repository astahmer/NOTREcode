import { assert, describe, it } from '@effect/vitest'
import { builtCli, openPanel, openSession, openThreads, platform, runNotre, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * CSV files an agent hands over, opened from their card, at 1280 and 390 px: a wide French `;` file scrolls sideways in its
 * own box and keeps its header, the page never moves; Source shows the file's text; a 20,000-row file draws one page of rows
 * and its last page is one press away. In the Deliverables lightbox the arrows scroll the table, not the files.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/artifacts/artifacts/{desktop,phone}-csv-table-0….webp`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true, colorScheme: 'dark' },
]

const months = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre']
const wide = [
  ['Produit', ...months].join(';'),
  ...Array.from({ length: 60 }, (_, row) =>
    [`"Article ${row + 1}, réf. A-${1_000 + row}"`, ...months.map((_, month) => `${row + month + 1} 250,50 €`)].join(';'),
  ),
].join('\r\n')
const long = `id,host,duration_ms\n${Array.from({ length: 20_000 }, (_, row) => `${row + 1},runner-${(row % 7) + 1},${(row * 37) % 9_000}`).join('\n')}\n`

const turns = [
  { toolCalls: [{ name: 'tools_search', params: { query: 'hand files to the person: artifacts.deliver' } }] },
  {
    toolCalls: [
      {
        name: 'artifacts_deliver',
        params: {
          files: [
            { name: 'ventes-2026.csv', text: wide },
            { name: 'runs.csv', text: long },
          ],
        },
      },
    ],
  },
  { text: ['Here are both files.'] },
]

const scroller = '[data-file-preview-table-scroll]'
const lightboxScroller = '[data-deliverables-lightbox] [data-deliverables-table-scroll]'

/** Where the table's own box and the page stand, and whether the header is still at the box's top. */
const places = (page: Page, selector = scroller) =>
  Effect.promise(() =>
    page.evaluate(at => {
      const box = document.querySelector(at)
      const head = box?.querySelector('thead th')
      if (box === null || head === null || head === undefined) throw new Error('no table')
      return {
        left: box.scrollLeft,
        top: box.scrollTop,
        wider: box.scrollWidth > box.clientWidth,
        rows: box.querySelectorAll('tbody tr').length,
        headAtTop: Math.abs(head.getBoundingClientRect().top - box.getBoundingClientRect().top) < 2,
        pageFits: document.documentElement.scrollWidth <= innerWidth,
      }
    }, selector),
  )

/** Which edge a column's header lines up at. */
const headerAlign = (page: Page, column: number) =>
  Effect.promise(() =>
    page
      .locator(`${scroller} thead th`)
      .nth(column)
      .evaluate(head => getComputedStyle(head).textAlign),
  )

const Turn = Schema.fromJsonString(Schema.Struct({ state: Schema.Literal('completed'), threadId: Schema.String }))

/** `notre chat new` on this session's home: the real agent turn that hands both files over. Answers its thread id. */
const handOver = Effect.fn('hand both files over')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const cwd = path.join(home, '..', 'project')
  const script = path.join(home, '..', 'turns.json')
  yield* fs.makeDirectory(cwd, { recursive: true })
  yield* fs.writeFileString(script, JSON.stringify(turns))
  const { stdout } = yield* runNotre({
    bundle: yield* builtCli,
    home,
    cwd,
    args: ['chat', 'new', 'Export the sales and the runs', '--yes', '--json'],
    env: { NOTRECODE_PROJECT: cwd, NOTRECODE_SCRIPTED_MODEL: script },
  })
  const turn = yield* Schema.decodeEffect(Turn)(stdout)

  return turn.threadId
})

const openFile = (page: Page, name: string) => Effect.promise(() => page.locator(`[data-file-row="${name}"] [data-file-open]`).first().click())

describe('web: a CSV file handed over opens as a table', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'scrolls inside its own box under a header that stays, shows its source, and pages through 20,000 rows',
      () =>
        Effect.gen(function* () {
          const artifacts = new URL('../artifacts', import.meta.url).pathname
          const { home, paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Ready.'] }]), { artifacts })
          const thread = yield* handOver(home)
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `${viewport.name}-csv-table-${name}.webp`)
            yield* openThreads(page, viewport)
            yield* Effect.promise(() => page.locator(`#thread-list-island [data-thread="${thread}"]`).click())
            yield* seeText(page, '[data-file-row="ventes-2026.csv"]', 'Table · CSV')

            yield* openFile(page, 'ventes-2026.csv')
            yield* seeText(page, '[data-file-preview-table-count]', '60 rows · 13 columns')
            assert.strictEqual(yield* headerAlign(page, 1), 'start', 'words start at the start')
            assert.strictEqual(yield* headerAlign(page, 2), 'end', "a number column's header stands over its numbers")
            yield* shoot('01-table')
            yield* Effect.promise(() => page.locator(scroller).evaluate(box => box.scrollTo(400, 300)))
            const scrolled = yield* places(page)
            assert.isTrue(scrolled.wider, 'the table is wider than its box')
            assert.isAbove(scrolled.left, 0)
            assert.isAbove(scrolled.top, 0)
            assert.isTrue(scrolled.headAtTop, 'the header stays')
            assert.isTrue(scrolled.pageFits, 'only the table scrolls sideways')
            yield* shoot('02-scrolled')
            yield* Effect.promise(() => page.locator('[data-file-preview-view="source"]').click())
            yield* seeText(page, '[data-file-preview-source]', 'Produit;Janvier;Février')
            yield* Effect.promise(() => page.locator('[data-file-preview-view="rendered"]').click())
            yield* seeText(page, '[data-file-preview-table-count]', '60 rows')

            if (viewport.touch === true) {
              yield* Effect.promise(() => page.goBack())
              yield* seeGone(page, scroller)
            }
            yield* openFile(page, 'runs.csv')
            yield* seeText(page, '[data-file-preview-table-count]', 'Rows 1–500 of 20,000 · 3 columns')
            assert.strictEqual((yield* places(page)).rows, 500)
            yield* Effect.promise(() => page.locator(`${scroller}:visible`).evaluate(box => box.scrollTo(0, 2_000)))
            const last = page.locator('[data-file-preview-table-page="last"]')
            if (viewport.touch === true) assert.isAtLeast((yield* Effect.promise(() => last.boundingBox()))?.height ?? 0, 44)
            yield* Effect.promise(() => last.click())
            yield* seeText(page, '[data-file-preview-table-count]', 'Rows 19,501–20,000 of 20,000')
            assert.strictEqual((yield* places(page)).top, 0, 'another page starts at its top')
            yield* shoot('03-last-page')

            // The same file in the Deliverables lightbox, whose arrows step through the files: not from inside the table.
            yield* openPanel({ page, kind: 'deliverables', params: { threadId: thread } })
            const card = page.locator('[data-artifact]', { hasText: 'ventes-2026.csv' }).first().locator('[data-deliverable-open]')
            yield* Effect.promise(() => card.click())
            yield* seeVisible(page, lightboxScroller)
            yield* Effect.promise(() => page.locator(lightboxScroller).press('ArrowRight'))
            yield* Effect.promise(() => page.waitForFunction(at => (document.querySelector(at)?.scrollLeft ?? 0) > 0, lightboxScroller))
            yield* seeText(page, '[data-deliverables-preview-name]', 'ventes-2026.csv')
            yield* shoot('04-lightbox')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, one CLI turn with a 20,000-row file, then two viewports.
      120_000,
    )
  })
})
