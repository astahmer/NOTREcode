import { assert, describe, it } from '@effect/vitest'
import { fill, openSession, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'

/**
 * CSV and TSV code blocks of an answer, sent from the composer at 1280 and 390 px: the text stays in sight from the first
 * streamed line to the drawn table, also while the table's own code is slow to load; the table scrolls in its own box, Code
 * shows the source, Copy hands it over, and broken text stays code. `NOTRECODE_SCREENSHOTS=1` writes
 * `plugins/artifacts/artifacts/{desktop,phone}-table-block-0….webp`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true, colorScheme: 'dark' },
]

const months = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre']
const wide = [
  ['Produit', ...months].join(';'),
  ...Array.from({ length: 40 }, (_, row) => [`"Article ${row + 1}, réf. A-${1_000 + row}"`, ...months.map((_, month) => `${row + month + 1},50`)].join(';')),
].join('\n')
const broken = 'host,ms\nrunner-1,12\nrunner-2'

/** An answer in pieces of a few characters, as a model streams it. */
const streamed = (text: string) => ({ text: text.match(/[\s\S]{1,24}/gu) ?? [] })
const turns = viewports.flatMap(() => [
  streamed(`Sales per month:\n\n\`\`\`csv\n${wide}\n\`\`\`\n\nThe best month is December.`),
  streamed(`Two blocks:\n\n\`\`\`tsv\nname\tsize\nDoe; Jo\t2\n\`\`\`\n\n\`\`\`csv\n${broken}\n\`\`\`\n\nThe last row is short.`),
])

const composer = '#message-draft'
const block = '#messages [data-table-block]'
const scroller = `${block} [data-table-block-table-scroll]`

/** Counts, on the page's root, the frames a csv block was seen in and those in which it showed neither its code nor its table. */
const watchBlocks = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const seen = { frames: 0, blank: 0 }
      const look = () => {
        for (const frame of document.querySelectorAll('#messages [data-markdown-code]')) {
          if (frame.querySelector('[data-code-language]')?.textContent !== 'csv') continue
          seen.frames += 1
          if (![...frame.querySelectorAll('pre, table')].some(each => each.getBoundingClientRect().height > 0)) seen.blank += 1
        }
        document.documentElement.dataset['blockFrames'] = String(seen.frames)
        document.documentElement.dataset['blankFrames'] = String(seen.blank)
        requestAnimationFrame(look)
      }
      requestAnimationFrame(look)
    }),
  )
const blankFrames = (page: Page) => Effect.promise(() => page.evaluate(() => document.documentElement.dataset['blankFrames']))

describe('web: a CSV code block of an answer', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'never blanks while it arrives, scrolls in its own box, copies its source, and leaves broken text as code',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify(turns), {
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          for (const viewport of viewports) {
            const page = yield* open(viewport, { serviceWorkers: 'block' })
            const shoot = (name: string) => paths.shoot(page, `${viewport.name}-table-block-${name}.webp`)
            const send = (text: string) => fill(page, composer, text).pipe(Effect.andThen(press(page, composer, 'Enter')))
            yield* Effect.promise(() => page.context().grantPermissions(['clipboard-read', 'clipboard-write']))
            // The table's own code arrives only once the block was seen waiting for it, as on a slow line.
            let asked = 0
            yield* Effect.promise(() =>
              page.route(/\/assets\/table-block-[^/]+\.js$/u, async route => {
                asked += 1
                await page.waitForFunction(() => Number(document.documentElement.dataset['blockFrames']) > 10)
                await route.continue()
              }),
            )
            yield* watchBlocks(page)

            yield* send('Sales per month as CSV')
            yield* seeText(page, `${block} [data-table-block-table-count]`, '40 rows · 13 columns')
            yield* seeAttached(page, '#run-state[data-state="completed"]')
            assert.strictEqual(asked, 1, 'the table is code of its own, asked for once')
            assert.strictEqual(yield* blankFrames(page), '0', 'no frame shows an empty block')
            yield* Effect.promise(() => page.locator(block).first().scrollIntoViewIfNeeded())
            yield* shoot('01-table')

            const places = yield* Effect.promise(() =>
              page
                .locator(scroller)
                .first()
                .evaluate(box => {
                  box.scrollTo(300, 200)
                  return {
                    left: box.scrollLeft,
                    top: box.scrollTop,
                    height: box.getBoundingClientRect().height,
                    pageFits: document.documentElement.scrollWidth <= innerWidth,
                  }
                }),
            )
            assert.isAbove(places.left, 0, 'the table scrolls sideways')
            assert.isAbove(places.top, 0, 'and down')
            assert.isAtMost(places.height, 480)
            assert.isTrue(places.pageFits, 'only the table scrolls sideways')

            const pick = (view: string) => page.locator(`${block} [data-table-block-view="${view}"]`).first()
            if (viewport.touch === true) assert.isAtLeast((yield* Effect.promise(() => pick('code').boundingBox()))?.height ?? 0, 44)
            const copied = Effect.promise(async () => {
              await page.evaluate(() => navigator.clipboard.writeText(''))
              await page
                .locator('#messages [data-markdown-code]', { has: page.locator('[data-table-block]') })
                .first()
                .locator('[data-copy-code]')
                .click()
              await page.waitForFunction(async () => (await navigator.clipboard.readText()) !== '')
              return page.evaluate(() => navigator.clipboard.readText())
            })
            assert.strictEqual(yield* copied, wide, 'Copy from the table hands over the source')
            yield* Effect.promise(() => pick('code').click())
            yield* seeText(page, `${block} pre code`, 'Produit;Janvier;Février')
            assert.strictEqual(yield* copied, wide, 'and from the code')
            yield* shoot('02-code')
            yield* Effect.promise(() => pick('table').click())

            yield* send('A TSV and a broken CSV')
            yield* seeText(page, `${block} [data-table-block-table-count]`, '1 row · 2 columns')
            const plain = page.locator('#messages [data-table-block="plain"]')
            yield* Effect.promise(() => plain.waitFor())
            assert.strictEqual(yield* Effect.promise(() => plain.locator('pre code').textContent()), broken)
            assert.strictEqual(yield* Effect.promise(() => plain.locator('button, table').count()), 0)
            assert.strictEqual(yield* blankFrames(page), '0', 'nor once that code is there')
            yield* Effect.promise(() => plain.scrollIntoViewIfNeeded())
            yield* shoot('03-tsv-and-broken')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then four scripted turns over two viewports.
      120_000,
    )
  })
})
