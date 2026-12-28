import { assert, describe, it } from '@effect/vitest'
import { pageDiff, type PagePart } from '../src/page-diff.ts'

/** Where two options of a mockup differ: the smallest thing that does, what one side alone has, and when an outline would point nowhere. */

const page = (...parts: ReadonlyArray<readonly [path: string, sign: string, area: number]>): ReadonlyArray<PagePart> =>
  parts.map(([path, sign, area]) => ({ path, sign, area }))

const list = page(['0', 'main', 0.9], ['0.0', 'title', 0.05], ['0.1', 'rows', 0.6], ['0.1.0', 'row-1', 0.1], ['0.1.1', 'row-2', 0.1])

describe('where two pages differ', () => {
  it('a page drawn the same differs nowhere', () => {
    assert.deepStrictEqual(pageDiff(list, list), { kind: 'same' })
  })

  it('outlines the row that changed, not the list and the page that grew with it', () => {
    const other = page(['0', 'main+', 0.9], ['0.0', 'title', 0.05], ['0.1', 'rows+', 0.6], ['0.1.0', 'row-1', 0.1], ['0.1.1', 'row-2 bold', 0.1])
    assert.deepStrictEqual(pageDiff(list, other), { kind: 'parts', mine: ['0.1.1'], other: ['0.1.1'] })
  })

  it('outlines whole what only one side has, on that side', () => {
    const other = [...list, ...page(['0.2', 'bar', 0.1], ['0.2.0', 'save', 0.02], ['0.2.1', 'cancel', 0.02])]
    assert.deepStrictEqual(pageDiff(list, other), { kind: 'parts', mine: [], other: ['0.2'] })
  })

  it('says so instead of outlining a page that is mostly another one', () => {
    const other = page(['0', 'main', 0.9], ['0.0', 'title', 0.05], ['0.1', 'grid', 0.6])
    assert.deepStrictEqual(pageDiff(list, other), { kind: 'most' })
  })

  it('many small differences over most of a page are outlined nowhere either', () => {
    const cells = (sign: string) => page(...Array.from({ length: 10 }, (_, index) => [`0.${String(index)}`, `${sign}${String(index)}`, 0.01] as const))
    assert.deepStrictEqual(pageDiff(cells('a'), cells('b')), { kind: 'most' })
  })
})
