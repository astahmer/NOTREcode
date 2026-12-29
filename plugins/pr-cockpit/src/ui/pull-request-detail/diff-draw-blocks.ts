import { groupThousands } from '../../domain/pull-request-file-diff.ts'
import type { PatchDisplayBlock } from '../../domain/patch-expansion.ts'
import type { ReviewAnchor } from '../../domain/pull-request-review.ts'
import type { PatchHunk, PatchLine } from '../../domain/unified-patch.ts'
import type { WhitespaceLine } from '../../domain/whitespace-changes.ts'

export interface HunkLinePlace {
  readonly hunkIndex: number
  readonly lineIndex: number
  readonly ordinal: number
  readonly line: PatchLine
}

// oxlint-disable-next-line antislop/no-export-bag -- the diff draw seam: the detail panel and files view plus the draw block tests share hunk line places, counts, drawing and below-text helpers
export const hunkLinePlacesOf = (hunks: ReadonlyArray<PatchHunk>): ReadonlyArray<HunkLinePlace> => {
  const places: Array<HunkLinePlace> = []
  let ordinal = 0
  for (const [hunkIndex, hunk] of hunks.entries()) {
    for (const [lineIndex, line] of hunk.lines.entries()) {
      ordinal += 1
      places.push({ hunkIndex, lineIndex, ordinal, line })
    }
  }
  return places
}

export const hunkLineCountOf = (hunks: ReadonlyArray<PatchHunk>): number => hunks.reduce((count, hunk) => count + hunk.lines.length, 0)

export const hunkLinesThroughAnchorOf = (hunks: ReadonlyArray<PatchHunk>, anchor: ReviewAnchor): number | null => {
  let count = 0
  let found: number | null = null
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      count += 1
      const lineNumber = anchor.end.side === 'old' ? line.oldLine : line.newLine
      if (lineNumber === anchor.end.line) {
        found = count
      }
    }
  }
  return found
}

export interface DiffDrawAnnotation {
  readonly line: number
  readonly spotKey: string | null
  readonly discussions: number
  readonly keptComments: number
  readonly openBoxes: number
}

export interface DiffBelow {
  readonly rows: number
  readonly discussions: number
  readonly keptComments: number
  readonly openBoxes: number
  readonly nextAnnotationLine: number | null
  readonly nextSpotKey: string | null
}

export interface DiffDraw {
  readonly blocks: ReadonlyArray<PatchDisplayBlock>
  readonly rows: ReadonlyMap<number, ReadonlyArray<WhitespaceLine>>
  readonly drawnLines: number
  readonly hiddenLines: number
  readonly below: DiffBelow
}

const emptyBelow: DiffBelow = {
  rows: 0,
  discussions: 0,
  keptComments: 0,
  openBoxes: 0,
  nextAnnotationLine: null,
  nextSpotKey: null,
}

const cutRowsOf = (rows: ReadonlyArray<WhitespaceLine>, take: number, count: number): ReadonlyArray<WhitespaceLine> => {
  if (take >= count) {
    return rows
  }
  let last = -1
  for (const [index, row] of rows.entries()) {
    if (row.hunkLines.some(({ index: lineIndex }) => lineIndex < take)) {
      last = index
    }
  }
  return last === -1 ? [] : rows.slice(0, last + 1)
}

export const drawDiffBlocks = (options: {
  readonly blocks: ReadonlyArray<PatchDisplayBlock>
  readonly rowsOf: (hunkIndex: number, hunk: PatchHunk) => ReadonlyArray<WhitespaceLine>
  readonly limit: number
  readonly annotations: ReadonlyArray<DiffDrawAnnotation>
}): DiffDraw => {
  const { blocks, rowsOf, limit, annotations } = options
  const totalLines = blocks.reduce((count, block) => count + (block._tag === 'Hunk' ? block.hunk.lines.length : 0), 0)
  if (totalLines <= limit) {
    const rows = new Map<number, ReadonlyArray<WhitespaceLine>>()
    for (const block of blocks) {
      if (block._tag === 'Hunk') {
        rows.set(block.hunkIndex, rowsOf(block.hunkIndex, block.hunk))
      }
    }
    return { blocks, rows, drawnLines: totalLines, hiddenLines: 0, below: emptyBelow }
  }
  let remaining = limit
  let offset = 0
  const drawnOrdinals = new Set<number>()
  const drawnBlocks: Array<PatchDisplayBlock> = []
  const rows = new Map<number, ReadonlyArray<WhitespaceLine>>()
  for (const block of blocks) {
    if (remaining <= 0) {
      break
    }
    if (block._tag !== 'Hunk') {
      drawnBlocks.push(block)
      continue
    }
    const { hunk, hunkIndex } = block
    const count = hunk.lines.length
    if (count === 0) {
      drawnBlocks.push(block)
      rows.set(hunkIndex, rowsOf(hunkIndex, hunk))
      continue
    }
    const take = Math.min(remaining, count)
    if (take <= 0) {
      break
    }
    const fullRows = rowsOf(hunkIndex, hunk)
    const drawnRows = cutRowsOf(fullRows, take, count)
    for (const row of drawnRows) {
      for (const hunkLine of row.hunkLines) {
        drawnOrdinals.add(offset + hunkLine.index + 1)
      }
    }
    drawnBlocks.push(block)
    rows.set(hunkIndex, drawnRows)
    remaining -= take
    offset += count
    if (remaining <= 0) {
      break
    }
  }
  const hidden = annotations.filter(annotation => !drawnOrdinals.has(annotation.line))
  let discussions = 0
  let keptComments = 0
  let openBoxes = 0
  let nextAnnotationLine: number | null = null
  let nextSpotKey: string | null = null
  for (const annotation of hidden) {
    discussions += annotation.discussions
    keptComments += annotation.keptComments
    openBoxes += annotation.openBoxes
    if (nextAnnotationLine === null || annotation.line < nextAnnotationLine) {
      nextAnnotationLine = annotation.line
      nextSpotKey = annotation.spotKey
    }
  }
  const limitReached = Math.min(totalLines, Math.max(0, limit))
  const hiddenLines = totalLines - limitReached
  return {
    blocks: drawnBlocks,
    rows,
    drawnLines: limitReached,
    hiddenLines,
    below: { rows: hiddenLines, discussions, keptComments, openBoxes, nextAnnotationLine, nextSpotKey },
  }
}

const plural = (count: number, singular: string, pluralForm: string = `${singular}s`): string =>
  `${groupThousands(count)} ${count === 1 ? singular : pluralForm}`

export const diffBelowText = (below: DiffBelow): string => {
  const parts = [
    below.discussions > 0 ? plural(below.discussions, 'discussion') : null,
    below.keptComments > 0 ? plural(below.keptComments, 'kept comment') : null,
    below.openBoxes > 0 ? plural(below.openBoxes, 'open box', 'open boxes') : null,
  ].filter(part => part !== null)
  const rows = `${plural(below.rows, 'more line')} below`
  const list = parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1) ?? ''}`
  return parts.length === 0 ? rows : `${rows}, with ${list}`
}

export const showMoreLinesLabel = (hiddenRows: number, step: number): string => `Show ${plural(Math.min(step, hiddenRows), 'more line')}`
