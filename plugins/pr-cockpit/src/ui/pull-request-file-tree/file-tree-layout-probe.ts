import { Mount } from '@effect/ui'
import { Effect, Queue, Schema, Stream } from 'effect'
import { growRightWidthWithinPane } from '../design/panel-layout.ts'
import { FILE_TREE_COLUMN_GAP_PX, fileTreeLayerWidthOf } from './file-tree-width.ts'

export const FILE_TREE_COMPACT_BELOW_PX = 42 * 16

// oxlint-disable-next-line antislop/no-export-bag -- the file tree layout probe: the detail panel runs the measured layout steps and stream, and the layout probe tests check the same box, width and column helpers
export const fileTreePaneContainerOf = <N extends { closest(selector: string): N | null }>(node: N): N => node.closest('[data-wb-body]') ?? node

export const fileTreePaneContentWidth = (clientWidth: number, paddingInlineStart: number, paddingInlineEnd: number): number =>
  Math.max(0, clientWidth - paddingInlineStart - paddingInlineEnd)

export const fileTreePaneCompactOf = (clientWidth: number, paddingInlineStart: number, paddingInlineEnd: number): boolean =>
  fileTreePaneContentWidth(clientWidth, paddingInlineStart, paddingInlineEnd) < FILE_TREE_COMPACT_BELOW_PX

export interface ContentBox {
  readonly clientWidth: number
  readonly paddingInlineStart: number
  readonly paddingInlineEnd: number
}

const contentBoxOf = (element: HTMLElement): ContentBox => {
  const style = getComputedStyle(element)
  return {
    clientWidth: element.clientWidth,
    paddingInlineStart: Number.parseFloat(style.paddingInlineStart) || 0,
    paddingInlineEnd: Number.parseFloat(style.paddingInlineEnd) || 0,
  }
}

export interface FileTreeLayoutMeasurement {
  readonly compact: boolean
  readonly diffNarrow: boolean
}

export interface FileTreeLayoutState {
  readonly last: FileTreeLayoutMeasurement | null
  readonly columnNarrow: boolean | null
  readonly columnPaneWidth: number | null
}

const initialFileTreeLayoutState: FileTreeLayoutState = {
  last: null,
  columnNarrow: null,
  columnPaneWidth: null,
}

export interface FileTreeLayoutBoxes {
  readonly diffColumn: ContentBox | null
  readonly pane: ContentBox
  readonly root: ContentBox
}

const fileTreePredictedDiffColumnWidthOf = (pane: ContentBox, root: ContentBox, treeOpen: boolean): number => {
  const paneWidth = fileTreePaneContentWidth(pane.clientWidth, pane.paddingInlineStart, pane.paddingInlineEnd)
  const rootWidth = fileTreePaneContentWidth(root.clientWidth, root.paddingInlineStart, root.paddingInlineEnd)
  if (!treeOpen || paneWidth < FILE_TREE_COMPACT_BELOW_PX) {
    return rootWidth
  }
  const filesWidth = growRightWidthWithinPane(paneWidth, rootWidth)
  return Math.max(0, filesWidth - fileTreeLayerWidthOf(filesWidth) - FILE_TREE_COLUMN_GAP_PX)
}

interface FileTreeLayoutStep {
  readonly measurement: FileTreeLayoutMeasurement
  readonly state: FileTreeLayoutState
}

export const fileTreeLayoutStepOf = (
  boxes: FileTreeLayoutBoxes,
  treeOpen: boolean,
  previous: FileTreeLayoutState = initialFileTreeLayoutState,
): FileTreeLayoutStep => {
  const paneWidth = fileTreePaneContentWidth(boxes.pane.clientWidth, boxes.pane.paddingInlineStart, boxes.pane.paddingInlineEnd)
  const compact = paneWidth < FILE_TREE_COMPACT_BELOW_PX
  let diffNarrow: boolean
  let columnNarrow = previous.columnNarrow
  let columnPaneWidth = previous.columnPaneWidth
  if (boxes.diffColumn !== null) {
    diffNarrow = fileTreePaneCompactOf(boxes.diffColumn.clientWidth, boxes.diffColumn.paddingInlineStart, boxes.diffColumn.paddingInlineEnd)
    columnNarrow = diffNarrow
    columnPaneWidth = paneWidth
  } else if (columnNarrow !== null && columnPaneWidth === paneWidth) {
    diffNarrow = columnNarrow
  } else {
    diffNarrow = fileTreePredictedDiffColumnWidthOf(boxes.pane, boxes.root, treeOpen) < FILE_TREE_COMPACT_BELOW_PX
  }
  const measurement = { compact, diffNarrow }
  return {
    measurement,
    state: { last: measurement, columnNarrow, columnPaneWidth },
  }
}

export const fileTreeLayoutMeasurementOfBoxes = (
  diffColumn: ContentBox | null,
  pane: ContentBox,
  options: {
    readonly root?: ContentBox
    readonly treeOpen?: boolean
    readonly previous?: FileTreeLayoutState
  } = {},
): FileTreeLayoutMeasurement =>
  fileTreeLayoutStepOf(
    {
      diffColumn,
      pane,
      root: options.root ?? pane,
    },
    options.treeOpen ?? false,
    options.previous,
  ).measurement

export const fileTreeColumnChangeOf = <C>(observed: C | null, found: C | null): C | null | undefined => (found === observed ? undefined : found)

export const FileTreeLayoutProbe = Mount.makeStream('FileTreeLayoutProbe', { args: { treeOpen: Schema.Boolean } }, (node: HTMLElement, args, changes) =>
  Stream.callback<FileTreeLayoutMeasurement>(queue =>
    Effect.gen(function* () {
      let treeOpen = args.treeOpen
      let state = initialFileTreeLayoutState
      let column: HTMLElement | null = null
      let observer: ResizeObserver | null = null
      const pane = fileTreePaneContainerOf(node)
      const header = node.querySelector<HTMLElement>('[data-panel-header]')
      const queryColumn = () => node.querySelector<HTMLElement>('[data-pr-diff-column]')
      const measureHeader = () => {
        const height = header?.getBoundingClientRect().height ?? 0
        if (height > 0) {
          node.style.setProperty('--pr-file-tree-top', `${Math.ceil(height + 8)}px`)
        }
      }
      const measure = () => {
        measureHeader()
        const found = queryColumn()
        if (found !== column) {
          if (column !== null) {
            observer?.unobserve(column)
          }
          column = found
          if (column !== null) {
            observer?.observe(column)
          }
        }
        const previous = state.last
        const step = fileTreeLayoutStepOf(
          {
            diffColumn: column === null ? null : contentBoxOf(column),
            pane: contentBoxOf(pane),
            root: contentBoxOf(node),
          },
          treeOpen,
          state,
        )
        state = step.state
        if (previous === null || step.measurement.compact !== previous.compact || step.measurement.diffNarrow !== previous.diffNarrow) {
          Queue.offerUnsafe(queue, step.measurement)
        }
      }
      observer = new ResizeObserver(() => measure())
      const mutation = new MutationObserver(() => {
        const found = queryColumn()
        if (fileTreeColumnChangeOf(column, found) === undefined) {
          return
        }
        measure()
      })
      measure()
      observer.observe(pane)
      if (header !== null) {
        observer.observe(header)
      }
      mutation.observe(node, { childList: true, subtree: true })
      yield* Effect.forkScoped(
        Stream.runForEach(changes, ({ treeOpen: next }) =>
          Effect.sync(() => {
            if (next === treeOpen) {
              return
            }
            treeOpen = next
            measure()
          }),
        ),
      )
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          observer?.disconnect()
          mutation.disconnect()
        }),
      )
    }),
  ),
)
