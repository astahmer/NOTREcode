import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import type { PatchDisplayBlock } from '../../../src/domain/patch-expansion.ts'
import type { PatchHunk, PatchLine } from '../../../src/domain/unified-patch.ts'
import { realRowsOf } from '../../../src/domain/whitespace-changes.ts'
import { diffBelowText, drawDiffBlocks, showMoreLinesLabel } from '../../../src/ui/pull-request-detail/diff-draw-blocks.ts'

const line = (index: number): PatchLine => ({ kind: 'context', text: `line ${index}`, oldLine: index, newLine: index })

const hunk = (count: number, start = 1): PatchHunk => ({
  header: `@@ -${start},${count} +${start},${count} @@`,
  lines: Array.from({ length: count }, (_, index) => line(start + index)),
})

const hunkBlock = (block: PatchHunk, hunkIndex = 0): PatchDisplayBlock => ({
  _tag: 'Hunk',
  hunkIndex,
  hideHeader: false,
  hunk: block,
})

const gapBlock: PatchDisplayBlock = {
  _tag: 'Gap',
  gap: { gapIndex: 0, position: 'after', oldFirst: 10, oldLast: null, newFirst: 10, newLast: null, lineCount: null, lineAbove: 9, lineBelow: null },
}

const rowsOf = (_hunkIndex: number, block: PatchHunk) => realRowsOf(block)

describe('diff draw blocks', () => {
  it('returns the same blocks when no line is cut, keeping a trailing gap', () => {
    const blocks = [hunkBlock(hunk(3)), gapBlock]
    const draw = drawDiffBlocks({ blocks, rowsOf, limit: 3, annotations: [] })
    expect(draw.blocks).toBe(blocks)
    expect(draw.blocks[0]).toBe(blocks[0])
    expect(draw.blocks[1]).toBe(blocks[1])
    expect(draw.hiddenLines).toBe(0)
  })

  it('cuts at the limit, counts hunk lines and names the first annotation below', () => {
    const blocks = [hunkBlock(hunk(10))]
    const draw = drawDiffBlocks({
      blocks,
      rowsOf,
      limit: 4,
      annotations: [
        { line: 2, spotKey: 'a', discussions: 1, keptComments: 0, openBoxes: 0 },
        { line: 6, spotKey: 'b', discussions: 0, keptComments: 2, openBoxes: 0 },
        { line: 8, spotKey: 'c', discussions: 1, keptComments: 0, openBoxes: 1 },
      ],
    })
    expect(draw.drawnLines).toBe(4)
    expect(draw.hiddenLines).toBe(6)
    expect(draw.rows.get(0)).toHaveLength(4)
    expect(draw.below).toEqual({
      rows: 6,
      discussions: 1,
      keptComments: 2,
      openBoxes: 1,
      nextAnnotationLine: 6,
      nextSpotKey: 'b',
    })
    expect(diffBelowText(draw.below)).toBe('6 more lines below, with 1 discussion, 2 kept comments and 1 open box')
    expect(showMoreLinesLabel(draw.below.rows, 2000)).toBe('Show 6 more lines')
    expect(showMoreLinesLabel(5000, 2000)).toBe('Show 2,000 more lines')
  })

  it('counts an annotation only when its hunk line is below the drawn lines', () => {
    const draw = drawDiffBlocks({
      blocks: [hunkBlock(hunk(10))],
      rowsOf,
      limit: 5,
      annotations: [
        { line: 5, spotKey: 'a', discussions: 1, keptComments: 0, openBoxes: 0 },
        { line: 9, spotKey: 'b', discussions: 0, keptComments: 1, openBoxes: 0 },
      ],
    })
    expect(draw.below).toEqual({
      rows: 5,
      discussions: 0,
      keptComments: 1,
      openBoxes: 0,
      nextAnnotationLine: 9,
      nextSpotKey: 'b',
    })
  })

  it('never counts opened context lines toward the limit', () => {
    const opened: PatchDisplayBlock = {
      _tag: 'OpenedLines',
      gapIndex: 0,
      side: 'all',
      lines: Array.from({ length: 100 }, (_, index) => line(100 + index)),
    }
    const draw = drawDiffBlocks({ blocks: [opened, hunkBlock(hunk(20))], rowsOf, limit: 5, annotations: [] })
    expect(draw.drawnLines).toBe(5)
    expect(draw.hiddenLines).toBe(15)
    expect(draw.blocks[0]).toBe(opened)
  })
})
