import { diffLineRefOf } from './diff-placement.ts'
import type { DiffLineRef } from './pull-request-review.ts'
import type { PatchHunk, PatchLine } from './unified-patch.ts'
import type { WhitespaceLine } from './whitespace-changes.ts'

type SideBySideSide = 'old' | 'new'
type SideBySideVisual = 'context' | 'removed' | 'added' | 'note' | 'empty'

export interface SideBySideCell {
  readonly column: SideBySideSide
  readonly visual: SideBySideVisual
  readonly line: PatchLine | null
  readonly pointer: DiffLineRef | null
  readonly sourceRow: number | null
}

export interface SideBySideRow {
  readonly kind: 'unchanged' | 'changed' | 'note'
  readonly left: SideBySideCell
  readonly right: SideBySideCell
  readonly sourceRows: ReadonlyArray<number>
}

export type SideBySideSingleColumn = 'old' | 'new' | null

const emptyCell = (column: SideBySideSide): SideBySideCell => ({
  column,
  visual: 'empty',
  line: null,
  pointer: null,
  sourceRow: null,
})

const lineCell = (column: SideBySideSide, visual: SideBySideVisual, line: PatchLine, sourceRow: number, pointer: DiffLineRef | null): SideBySideCell => ({
  column,
  visual,
  line,
  pointer,
  sourceRow,
})

interface PendingLine {
  readonly sourceRow: number
  readonly line: PatchLine
  readonly notes: Array<{ readonly sourceRow: number; readonly row: WhitespaceLine; readonly side: SideBySideSide | 'both' }>
}

interface IndexedLine {
  readonly index: number
  readonly line: PatchLine
}

const indexedLinesOf = (rows: ReadonlyArray<WhitespaceLine>): ReadonlyArray<IndexedLine> => {
  const seen = new Set<PatchLine>()
  const entries: Array<IndexedLine> = []
  for (const row of rows) {
    for (const entry of row.hunkLines) {
      if (seen.has(entry.line)) {
        continue
      }
      seen.add(entry.line)
      entries.push({ index: entry.index, line: entry.line })
    }
  }
  return entries.toSorted((left, right) => left.index - right.index)
}

const noteSideOf = (row: WhitespaceLine, indexed: ReadonlyArray<IndexedLine>): SideBySideSide | 'both' => {
  const note = row.hunkLines[0]
  if (note === undefined) {
    return 'both'
  }
  let previous: PatchLine | undefined
  for (const entry of indexed) {
    if (entry.index >= note.index) {
      break
    }
    if (entry.line.kind !== 'note') {
      previous = entry.line
    }
  }
  switch (previous?.kind) {
    case 'removed':
      return 'old'
    case 'added':
      return 'new'
    default:
      return 'both'
  }
}

const noteRow = (sourceRow: number, row: WhitespaceLine, side: SideBySideSide | 'both'): SideBySideRow => {
  const line = row.drawnLine
  const left = side === 'old' || side === 'both' ? lineCell('old', 'note', line, sourceRow, null) : emptyCell('old')
  const right = side === 'new' || side === 'both' ? lineCell('new', 'note', line, sourceRow, null) : emptyCell('new')
  return { kind: 'note', left, right, sourceRows: [sourceRow] }
}

export const sideBySideRowsOf = (rows: ReadonlyArray<WhitespaceLine>): ReadonlyArray<SideBySideRow> => {
  const indexed = indexedLinesOf(rows)
  const out: Array<SideBySideRow> = []
  let removed: Array<PendingLine> = []
  let added: Array<PendingLine> = []
  let lastRemoved: PendingLine | null = null
  let lastAdded: PendingLine | null = null
  let looseNotes: Array<{ readonly sourceRow: number; readonly row: WhitespaceLine; readonly side: SideBySideSide | 'both' }> = []

  const flushRun = () => {
    if (removed.length === 0 && added.length === 0) {
      return
    }
    const count = Math.max(removed.length, added.length)
    for (let index = 0; index < count; index += 1) {
      const leftEntry = removed[index]
      const rightEntry = added[index]
      const left = leftEntry === undefined ? emptyCell('old') : lineCell('old', 'removed', leftEntry.line, leftEntry.sourceRow, diffLineRefOf(leftEntry.line))
      const right =
        rightEntry === undefined ? emptyCell('new') : lineCell('new', 'added', rightEntry.line, rightEntry.sourceRow, diffLineRefOf(rightEntry.line))
      const sourceRows: Array<number> = []
      if (leftEntry !== undefined) {
        sourceRows.push(leftEntry.sourceRow)
      }
      if (rightEntry !== undefined) {
        sourceRows.push(rightEntry.sourceRow)
      }
      out.push({ kind: 'changed', left, right, sourceRows })
      if (leftEntry !== undefined) {
        for (const note of leftEntry.notes) {
          out.push(noteRow(note.sourceRow, note.row, note.side === 'both' ? 'old' : note.side))
        }
      }
      if (rightEntry !== undefined) {
        for (const note of rightEntry.notes) {
          out.push(noteRow(note.sourceRow, note.row, note.side === 'both' ? 'new' : note.side))
        }
      }
    }
    for (const note of looseNotes) {
      out.push(noteRow(note.sourceRow, note.row, note.side))
    }
    removed = []
    added = []
    lastRemoved = null
    lastAdded = null
    looseNotes = []
  }

  for (const [sourceRow, row] of rows.entries()) {
    const kind = row.drawnLine.kind
    if (kind === 'note') {
      const side = noteSideOf(row, indexed)
      const note = { sourceRow, row, side }
      if (removed.length > 0 || added.length > 0) {
        if (side === 'old' && lastRemoved !== null) {
          lastRemoved.notes.push(note)
        } else if (side === 'new' && lastAdded !== null) {
          lastAdded.notes.push(note)
        } else if (side === 'both' && (lastRemoved !== null || lastAdded !== null)) {
          if (lastRemoved !== null) {
            lastRemoved.notes.push({ ...note, side: 'old' })
          } else if (lastAdded !== null) {
            lastAdded.notes.push({ ...note, side: 'new' })
          }
        } else {
          looseNotes.push(note)
        }
        continue
      }
      out.push(noteRow(sourceRow, row, side))
      continue
    }
    if (kind === 'removed') {
      const entry: PendingLine = { sourceRow, line: row.drawnLine, notes: [] }
      removed.push(entry)
      lastRemoved = entry
      continue
    }
    if (kind === 'added') {
      const entry: PendingLine = { sourceRow, line: row.drawnLine, notes: [] }
      added.push(entry)
      lastAdded = entry
      continue
    }
    flushRun()
    const leftLine = row.hunkLines[0]?.line ?? row.drawnLine
    const rightLine = row.hunkLines.at(-1)?.line ?? row.drawnLine
    const pointer = diffLineRefOf(row.drawnLine)
    out.push({
      kind: 'unchanged',
      left: lineCell('old', 'context', leftLine, sourceRow, pointer),
      right: lineCell('new', 'context', rightLine, sourceRow, pointer),
      sourceRows: [sourceRow],
    })
  }
  flushRun()
  return out
}

export const sideBySideSingleColumnOf = (hunks: ReadonlyArray<PatchHunk>): SideBySideSingleColumn => {
  let hasOld = false
  let hasNew = false
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'removed' || line.kind === 'context') {
        hasOld = true
      }
      if (line.kind === 'added' || line.kind === 'context') {
        hasNew = true
      }
    }
  }
  if (hasOld && !hasNew) {
    return 'old'
  }
  if (hasNew && !hasOld) {
    return 'new'
  }
  return null
}
