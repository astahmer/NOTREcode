import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import {
  FILE_TREE_COMPACT_BELOW_PX,
  fileTreeColumnChangeOf,
  fileTreeLayoutMeasurementOfBoxes,
  fileTreeLayoutStepOf,
  fileTreePaneCompactOf,
  fileTreePaneContainerOf,
  fileTreePaneContentWidth,
} from '../../../src/ui/pull-request-file-tree/file-tree-layout-probe.ts'
import { fileTreeLayerWidthOf } from '../../../src/ui/pull-request-file-tree/file-tree-width.ts'

interface FakeNode {
  readonly name: string
  closest(selector: string): FakeNode | null
}

const fakeNode = (name: string, closest: (selector: string) => FakeNode | null): FakeNode => ({ name, closest })

describe('file tree layout probe', () => {
  it('measures the workbench pane container that paneCompact asks, not the page lane', () => {
    const pane = fakeNode('pane', () => null)
    const lane = fakeNode('lane', selector => (selector === '[data-wb-body]' ? pane : null))
    expect(fileTreePaneContainerOf(lane)).toBe(pane)
  })

  it('falls back to the node when there is no workbench pane ancestor', () => {
    const node = fakeNode('node', () => null)
    expect(fileTreePaneContainerOf(node)).toBe(node)
  })

  it('measures the content box without the scrollbar and the inline padding', () => {
    const borderBoxWidth = 680
    const scrollbarWidth = 15
    const clientWidth = borderBoxWidth - scrollbarWidth
    expect(fileTreePaneContentWidth(clientWidth, 16, 12)).toBe(637)
    expect(fileTreePaneCompactOf(clientWidth, 16, 12)).toBe(true)
    expect(FILE_TREE_COMPACT_BELOW_PX).toBe(672)
  })

  it('measures the diff column content width separately from the pane for the side by side limit', () => {
    const pane = { clientWidth: 1000, paddingInlineStart: 16, paddingInlineEnd: 16 }
    const wide = { clientWidth: 700, paddingInlineStart: 12, paddingInlineEnd: 12 }
    const near = { clientWidth: 672, paddingInlineStart: 0, paddingInlineEnd: 0 }
    const narrow = { clientWidth: 671, paddingInlineStart: 0, paddingInlineEnd: 0 }
    expect(fileTreeLayoutMeasurementOfBoxes(wide, pane)).toEqual({ compact: false, diffNarrow: false })
    expect(fileTreeLayoutMeasurementOfBoxes(near, pane)).toEqual({ compact: false, diffNarrow: false })
    expect(fileTreeLayoutMeasurementOfBoxes(narrow, pane)).toEqual({ compact: false, diffNarrow: true })
    const tinyPane = { clientWidth: 600, paddingInlineStart: 10, paddingInlineEnd: 10 }
    expect(fileTreeLayoutMeasurementOfBoxes(narrow, tinyPane)).toEqual({ compact: true, diffNarrow: true })
  })

  it('measures a narrow pane and a narrow diff column before files are drawn', () => {
    const widePane = { clientWidth: 1000, paddingInlineStart: 16, paddingInlineEnd: 16 }
    const narrowPane = { clientWidth: 390, paddingInlineStart: 16, paddingInlineEnd: 16 }
    expect(fileTreeLayoutMeasurementOfBoxes(null, widePane)).toEqual({ compact: false, diffNarrow: false })
    expect(fileTreeLayoutMeasurementOfBoxes(null, narrowPane)).toEqual({ compact: true, diffNarrow: true })
    const column = { clientWidth: 600, paddingInlineStart: 12, paddingInlineEnd: 12 }
    expect(fileTreeLayoutMeasurementOfBoxes(column, widePane)).toEqual({ compact: false, diffNarrow: true })
  })

  it('predicts the first opening with the tree open from the pane less the tree width and gap', () => {
    const pane = { clientWidth: 800, paddingInlineStart: 0, paddingInlineEnd: 0 }
    const root = { clientWidth: 800, paddingInlineStart: 24, paddingInlineEnd: 24 }
    expect(fileTreeLayoutMeasurementOfBoxes(null, pane, { root, treeOpen: true })).toEqual({ compact: false, diffNarrow: true })
    expect(fileTreeLayoutMeasurementOfBoxes(null, pane, { root, treeOpen: false })).toEqual({ compact: false, diffNarrow: false })
    const widePane = { clientWidth: 1059, paddingInlineStart: 0, paddingInlineEnd: 0 }
    const wideRoot = { clientWidth: 880, paddingInlineStart: 24, paddingInlineEnd: 24 }
    expect(fileTreeLayoutMeasurementOfBoxes(null, widePane, { root: wideRoot, treeOpen: true })).toEqual({ compact: false, diffNarrow: true })
    expect(fileTreeLayoutMeasurementOfBoxes(null, widePane, { root: wideRoot, treeOpen: false })).toEqual({ compact: false, diffNarrow: false })
    expect(fileTreeLayerWidthOf(1000)).toBe(256)
    expect(fileTreeLayerWidthOf(400)).toBe(160)
    expect(fileTreeLayerWidthOf(0)).toBe(0)
  })

  it('keeps the last measured column width while the column is gone unless the pane changes', () => {
    const pane = { clientWidth: 819, paddingInlineStart: 0, paddingInlineEnd: 0 }
    const root = { clientWidth: 819, paddingInlineStart: 24, paddingInlineEnd: 24 }
    const narrowColumn = { clientWidth: 499, paddingInlineStart: 0, paddingInlineEnd: 0 }
    const measured = fileTreeLayoutStepOf({ diffColumn: narrowColumn, pane, root }, true)
    expect(measured.measurement).toEqual({ compact: false, diffNarrow: true })
    expect(measured.state.columnNarrow).toBe(true)
    expect(measured.state.columnPaneWidth).toBe(819)
    expect(fileTreeLayoutStepOf({ diffColumn: null, pane, root }, false, measured.state).measurement).toEqual({
      compact: false,
      diffNarrow: true,
    })
    const widePane = { clientWidth: 1200, paddingInlineStart: 0, paddingInlineEnd: 0 }
    const wideRoot = { clientWidth: 880, paddingInlineStart: 24, paddingInlineEnd: 24 }
    expect(fileTreeLayoutStepOf({ diffColumn: null, pane: widePane, root: wideRoot }, false, measured.state).measurement).toEqual({
      compact: false,
      diffNarrow: false,
    })
    const smallPane = { clientWidth: 800, paddingInlineStart: 0, paddingInlineEnd: 0 }
    const smallRoot = { clientWidth: 800, paddingInlineStart: 24, paddingInlineEnd: 24 }
    expect(fileTreeLayoutStepOf({ diffColumn: null, pane: smallPane, root: smallRoot }, true, measured.state).measurement).toEqual({
      compact: false,
      diffNarrow: true,
    })
  })

  it('does nothing when a mutation finds the column it already watches', () => {
    const column = {}
    expect(fileTreeColumnChangeOf(column, column)).toBeUndefined()
    expect(fileTreeColumnChangeOf(null, null)).toBeUndefined()
    expect(fileTreeColumnChangeOf(null, column)).toBe(column)
    expect(fileTreeColumnChangeOf(column, null)).toBeNull()
  })
})
