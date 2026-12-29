// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { DelimitedTable } from '../src/ui/delimited-table.ts'

/** The table a CSV or TSV file opens as, in the File preview panel and in the Deliverables lightbox (`src/ui/delimited-table.ts`). */

const table = (text: string, truncated = false) => HtmlScene.make(DelimitedTable, { name: 'sales.csv', text, tabs: false, truncated, marker: 'data-table' })

const rowsOf = (total: number) => `id,name\n${Array.from({ length: total }, (_, index) => `${index + 1},row ${index + 1}`).join('\n')}\n`

const notes = Locator.attr('data-table-notes')
const counts = Locator.attr('data-table-count')
const pageButton = (to: string) => Locator.attr('data-table-page', to)

describe('the table of a CSV or TSV file', () => {
  it.effect('names its columns, counts rows and columns, and draws every cell as text', () =>
    Effect.gen(function* () {
      const s = yield* table('city,total\n"Paris, FR",12\n<img src=x>,7\n')
      s.expect(counts)
        .toHaveText('2 rows · 2 columns')
        .expect(HtmlLocator.role('columnheader', { name: 'total' }))
        .toExist()
        .expect(HtmlLocator.role('region', { name: 'sales.csv, a table' }))
        .toHaveAttribute('tabindex', '0')
        .expect(HtmlLocator.role('cell', { name: 'Paris, FR' }))
        .toExist()
        .expect(HtmlLocator.role('cell', { name: '<img src=x>' }))
        .toExist()
        .expect(Locator.attr('src', 'x'))
        .toBeAbsent()
        .expect(notes)
        .toBeAbsent()
        .expect(pageButton('next'))
        .toBeAbsent()
    }),
  )

  it.effect('draws 500 rows of a long file at a time, and its pages reach the last one', () =>
    Effect.gen(function* () {
      const s = yield* table(rowsOf(20_000))
      s.expect(counts)
        .toHaveText('Rows 1–500 of 20,000 · 2 columns')
        .expect(HtmlLocator.role('cell', { name: 'row 501' }))
        .toBeAbsent()
        .expect(pageButton('previous'))
        .toBeDisabled()
        .click(pageButton('next'))
        .expect(HtmlLocator.role('cell', { name: 'row 501' }))
        .toExist()
        .click(pageButton('last'))
        .expect(counts)
        .toHaveText('Rows 19,501–20,000 of 20,000 · 2 columns')
        .expect(HtmlLocator.role('cell', { name: 'row 20000' }))
        .toExist()
        .expect(pageButton('next'))
        .toBeDisabled()
        .click(pageButton('first'))
        .expect(counts)
        .toHaveText('Rows 1–500 of 20,000 · 2 columns')
    }),
  )

  it.effect('says what it cuts: the end of a file too long to read, columns past 100, very long cells', () =>
    Effect.gen(function* () {
      const cut = yield* table('a,b\n1,2\n3,4\n5,', true)
      cut.expect(counts).toHaveText('The first 2 rows · 2 columns')
      const wide = yield* table(`${Array.from({ length: 120 }, (_, index) => `c${index + 1}`).join(',')}\n${'x'.repeat(1_200)}${','.repeat(119)}\n`)
      wide
        .expect(notes)
        .toHaveText(/Showing the first 100 of 120 columns\./)
        .expect(notes)
        .toHaveText(/Cells are cut after 1,000 characters\./)
        .expect(HtmlLocator.role('cell', { name: `${'x'.repeat(1_000)}…` }))
        .toExist()
        .expect(HtmlLocator.role('columnheader', { name: 'c100' }))
        .toExist()
        .expect(HtmlLocator.role('columnheader', { name: 'c101' }))
        .toBeAbsent()
    }),
  )

  it.effect('draws a broken file and says which rows are off', () =>
    Effect.gen(function* () {
      const s = yield* table('a,b\n1,2\n3\n4,5,6\n7,"open\n')
      s.expect(notes)
        .toHaveText(/2 rows have more or fewer cells than the header, the first is row 2\./)
        .expect(notes)
        .toHaveText(/A quote opened in row 4 is never closed/)
        // A column the header does not name still has one.
        .expect(HtmlLocator.role('columnheader', { name: 'Column 3' }))
        .toExist()
    }),
  )

  it.effect('an empty file says so, and a header alone counts no row', () =>
    Effect.gen(function* () {
      const empty = yield* table('')
      empty.expect(Locator.attr('data-table', 'empty')).toHaveText(/This file is empty/)
      const header = yield* table('a,b\n')
      header.expect(counts).toHaveText('0 rows · 2 columns')
    }),
  )
})
