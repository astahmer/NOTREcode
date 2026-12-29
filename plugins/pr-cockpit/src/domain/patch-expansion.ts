import type { PullRequestFileStatus } from './pull-request-files.ts'
import type { PatchHunk, PatchLine } from './unified-patch.ts'

const PATCH_GAP_STEP = 20
const PATCH_GAP_ALL_LIMIT = 1000
export const PATCH_TEXT_MISMATCH_SENTENCE = 'The file no longer matches this diff.'

type GapPosition = 'before' | 'between' | 'after'
export type GapPress = 'top' | 'bottom' | 'all'

export interface GapOpening {
  readonly top: number
  readonly bottom: number
  readonly all: boolean
}

const emptyGapOpening: GapOpening = { top: 0, bottom: 0, all: false }
export type GapOpenings = Readonly<Record<string, GapOpening>>

const openingOfGap = (openings: GapOpenings, index: number): GapOpening => openings[String(index)] ?? emptyGapOpening

// oxlint-disable-next-line antislop/no-export-bag -- the patch gap domain: the diff blocks, expansion state and view, files view and patch tests share gap splitting, openings, blocks, text and actions
export const pressGapOpening = (openings: GapOpenings, gapIndex: number, press: GapPress) => {
  const current = openingOfGap(openings, gapIndex)
  const next: GapOpening =
    press === 'all'
      ? { ...current, all: true }
      : press === 'top'
        ? { ...current, top: current.top + PATCH_GAP_STEP }
        : { ...current, bottom: current.bottom + PATCH_GAP_STEP }
  return { ...openings, [String(gapIndex)]: next }
}

export interface PatchGap {
  readonly index: number
  readonly position: GapPosition
  readonly oldFirst: number
  readonly oldLast: number | null
  readonly newFirst: number
  readonly newLast: number | null
  readonly lineCount: number | null
  readonly hunkAboveIndex: number | null
  readonly hunkBelowIndex: number | null
}

export interface RemainingGap {
  readonly gapIndex: number
  readonly position: GapPosition
  readonly oldFirst: number
  readonly oldLast: number | null
  readonly newFirst: number
  readonly newLast: number | null
  readonly lineCount: number | null
  readonly lineAbove: number | null
  readonly lineBelow: number | null
}

export type PatchDisplayBlock =
  | { readonly _tag: 'OpenedLines'; readonly gapIndex: number; readonly side: 'top' | 'bottom' | 'all'; readonly lines: ReadonlyArray<PatchLine> }
  | { readonly _tag: 'Gap'; readonly gap: RemainingGap }
  | { readonly _tag: 'Hunk'; readonly hunkIndex: number; readonly hunk: PatchHunk; readonly hideHeader: boolean }

export interface GapAction {
  readonly action: GapPress
  readonly label: string
  readonly visibleLabel: string
}

const HUNK_HEADER = /^@@ -(?<oldStart>\d+)(?:,(?<oldCount>\d+))? \+(?<newStart>\d+)(?:,(?<newCount>\d+))? @@/u

interface HunkRange {
  readonly oldFirst: number
  readonly oldEnd: number
  readonly newFirst: number
  readonly newEnd: number
}

const hunkRangeOf = (hunk: PatchHunk): HunkRange | null => {
  const groups = HUNK_HEADER.exec(hunk.header)?.groups
  if (groups === undefined) {
    return null
  }
  const oldStart = Number(groups['oldStart'])
  const newStart = Number(groups['newStart'])
  if (!Number.isInteger(oldStart) || !Number.isInteger(newStart)) {
    return null
  }
  const oldCount = groups['oldCount'] === undefined ? 1 : Number(groups['oldCount'])
  const newCount = groups['newCount'] === undefined ? 1 : Number(groups['newCount'])
  return {
    oldFirst: oldCount === 0 ? oldStart + 1 : oldStart,
    oldEnd: oldCount === 0 ? oldStart : oldStart + oldCount - 1,
    newFirst: newCount === 0 ? newStart + 1 : newStart,
    newEnd: newCount === 0 ? newStart : newStart + newCount - 1,
  }
}

const trailingContextOf = (hunk: PatchHunk): number => {
  let count = 0
  for (let index = hunk.lines.length - 1; index >= 0; index -= 1) {
    const kind = hunk.lines[index]?.kind
    if (kind === 'note') {
      continue
    }
    if (kind !== 'context') {
      break
    }
    count += 1
  }
  return count
}

const newSideMissingNewlineAtEnd = (hunk: PatchHunk): boolean => {
  let lastReal = -1
  for (let index = hunk.lines.length - 1; index >= 0; index -= 1) {
    if (hunk.lines[index]?.kind !== 'note') {
      lastReal = index
      break
    }
  }
  if (lastReal === -1 || hunk.lines[lastReal]?.newLine === null) {
    return false
  }
  return hunk.lines.slice(lastReal + 1).some(line => line.kind === 'note' && line.text.trim() === 'No newline at end of file')
}

export interface PatchGapsOptions {
  readonly status?: PullRequestFileStatus
  readonly newLineCount?: number | null
}

export const patchGapsOf = (hunks: ReadonlyArray<PatchHunk>, options: PatchGapsOptions = {}): ReadonlyArray<PatchGap> => {
  if (hunks.length === 0 || options.status === 'added' || options.status === 'removed') {
    return []
  }
  const ranges: Array<HunkRange> = []
  for (const hunk of hunks) {
    const range = hunkRangeOf(hunk)
    if (range === null) {
      return []
    }
    ranges.push(range)
  }
  const gaps: Array<PatchGap> = []
  const first = ranges[0]
  if (first === undefined) {
    return gaps
  }
  const beforeCount = Math.min(first.oldFirst - 1, first.newFirst - 1)
  if (beforeCount > 0) {
    gaps.push({
      index: gaps.length,
      position: 'before',
      oldFirst: 1,
      oldLast: beforeCount,
      newFirst: 1,
      newLast: beforeCount,
      lineCount: beforeCount,
      hunkAboveIndex: null,
      hunkBelowIndex: 0,
    })
  }
  for (let index = 0; index < ranges.length - 1; index += 1) {
    const current = ranges[index]
    const next = ranges[index + 1]
    if (current === undefined || next === undefined) {
      continue
    }
    const oldCount = next.oldFirst - current.oldEnd - 1
    const newCount = next.newFirst - current.newEnd - 1
    const count = Math.min(oldCount, newCount)
    if (count > 0) {
      const oldFirst = current.oldEnd + 1
      const newFirst = current.newEnd + 1
      gaps.push({
        index: gaps.length,
        position: 'between',
        oldFirst,
        oldLast: oldFirst + count - 1,
        newFirst,
        newLast: newFirst + count - 1,
        lineCount: count,
        hunkAboveIndex: index,
        hunkBelowIndex: index + 1,
      })
    }
  }
  const last = ranges.at(-1)
  const lastHunk = hunks.at(-1)
  if (last !== undefined && lastHunk !== undefined && trailingContextOf(lastHunk) >= 3 && !newSideMissingNewlineAtEnd(lastHunk)) {
    const oldFirst = last.oldEnd + 1
    const newFirst = last.newEnd + 1
    const knownLineCount = options.newLineCount
    if (knownLineCount === undefined || knownLineCount === null) {
      gaps.push({
        index: gaps.length,
        position: 'after',
        oldFirst,
        oldLast: null,
        newFirst,
        newLast: null,
        lineCount: null,
        hunkAboveIndex: hunks.length - 1,
        hunkBelowIndex: null,
      })
    } else {
      const count = Math.max(0, knownLineCount - last.newEnd)
      gaps.push({
        index: gaps.length,
        position: 'after',
        oldFirst,
        oldLast: oldFirst + count - 1,
        newFirst,
        newLast: newFirst + count - 1,
        lineCount: count,
        hunkAboveIndex: hunks.length - 1,
        hunkBelowIndex: null,
      })
    }
  }
  return gaps
}

export const splitPatchText = (text: string): ReadonlyArray<string> => {
  if (text === '') {
    return []
  }
  const lines = text.split('\n')
  if (lines.at(-1) === '') {
    lines.pop()
  }
  const first = lines[0]
  if (first !== undefined && first.startsWith('\uFEFF')) {
    lines[0] = first.slice(1)
  }
  return lines
}

export const patchTextMatchesHunks = (hunks: ReadonlyArray<PatchHunk>, text: string): boolean => {
  const lines = splitPatchText(text)
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.newLine === null) {
        continue
      }
      const actual = lines[line.newLine - 1]
      const expected = line.newLine === 1 && line.text.startsWith('\uFEFF') ? line.text.slice(1) : line.text
      if (actual === undefined || actual !== expected) {
        return false
      }
    }
  }
  return true
}

const linesOfGap = (gap: PatchGap, textLines: ReadonlyArray<string>, startOffset: number, count: number): ReadonlyArray<PatchLine> =>
  Array.from({ length: count }, (_, at) => {
    const offset = startOffset + at
    return {
      kind: 'context' as const,
      text: textLines[gap.newFirst - 1 + offset] ?? '',
      oldLine: gap.oldFirst + offset,
      newLine: gap.newFirst + offset,
    }
  })

const remainingGapOf = (gap: PatchGap, top: number, bottom: number, lineCount: number | null): RemainingGap => {
  if (lineCount === null) {
    return {
      gapIndex: gap.index,
      position: gap.position,
      oldFirst: gap.oldFirst,
      oldLast: null,
      newFirst: gap.newFirst,
      newLast: null,
      lineCount: null,
      lineAbove: gap.position === 'before' ? null : gap.newFirst > 1 ? gap.newFirst - 1 : null,
      lineBelow: null,
    }
  }
  const firstOld = gap.oldFirst + top
  const firstNew = gap.newFirst + top
  const lastOld = (gap.oldLast ?? gap.oldFirst + lineCount - 1) - bottom
  const lastNew = (gap.newLast ?? gap.newFirst + lineCount - 1) - bottom
  return {
    gapIndex: gap.index,
    position: gap.position,
    oldFirst: firstOld,
    oldLast: lastOld,
    newFirst: firstNew,
    newLast: lastNew,
    lineCount: lineCount - top - bottom,
    lineAbove: firstNew > 1 ? firstNew - 1 : null,
    lineBelow: gap.position === 'after' ? null : lastNew + 1,
  }
}

export interface PatchBlocksOptions {
  readonly hunks: ReadonlyArray<PatchHunk>
  readonly status?: PullRequestFileStatus
  readonly text: string | null
  readonly openings?: GapOpenings
}

export type PatchBlocksResult =
  | { readonly _tag: 'Mismatch'; readonly sentence: string }
  | { readonly _tag: 'Blocks'; readonly blocks: ReadonlyArray<PatchDisplayBlock> }

export const patchBlocksOf = (options: PatchBlocksOptions): PatchBlocksResult => {
  const { hunks, status, text } = options
  if (text !== null && !patchTextMatchesHunks(hunks, text)) {
    return { _tag: 'Mismatch', sentence: PATCH_TEXT_MISMATCH_SENTENCE }
  }
  const openings = options.openings ?? {}
  const textLines = text === null ? [] : splitPatchText(text)
  const gaps = patchGapsOf(hunks, {
    ...(status === undefined ? null : { status }),
    ...(text === null ? null : { newLineCount: textLines.length }),
  })
  const gapBelow = new Map<number, PatchGap>()
  for (const gap of gaps) {
    if (gap.hunkBelowIndex !== null) {
      gapBelow.set(gap.hunkBelowIndex, gap)
    }
  }
  const blocks: Array<PatchDisplayBlock> = []
  const openGap = (gap: PatchGap): boolean => {
    if (text === null || gap.lineCount === null) {
      blocks.push({ _tag: 'Gap', gap: remainingGapOf(gap, 0, 0, gap.lineCount) })
      return false
    }
    const count = gap.lineCount
    if (count === 0) {
      blocks.push({ _tag: 'Gap', gap: remainingGapOf(gap, 0, 0, 0) })
      return false
    }
    const opening = openingOfGap(openings, gap.index)
    if (opening.all) {
      blocks.push({ _tag: 'OpenedLines', gapIndex: gap.index, side: 'all', lines: linesOfGap(gap, textLines, 0, count) })
      return true
    }
    const top = Math.min(opening.top, count)
    const bottom = Math.min(opening.bottom, count - top)
    if (top + bottom >= count) {
      blocks.push({ _tag: 'OpenedLines', gapIndex: gap.index, side: 'all', lines: linesOfGap(gap, textLines, 0, count) })
      return true
    }
    if (top > 0) {
      blocks.push({ _tag: 'OpenedLines', gapIndex: gap.index, side: 'top', lines: linesOfGap(gap, textLines, 0, top) })
    }
    if (count - top - bottom > 0) {
      blocks.push({ _tag: 'Gap', gap: remainingGapOf(gap, top, bottom, count) })
    }
    if (bottom > 0) {
      blocks.push({ _tag: 'OpenedLines', gapIndex: gap.index, side: 'bottom', lines: linesOfGap(gap, textLines, count - bottom, bottom) })
    }
    return false
  }
  for (const [hunkIndex, hunk] of hunks.entries()) {
    const gap = gapBelow.get(hunkIndex)
    const hideHeader = gap !== undefined && openGap(gap)
    blocks.push({ _tag: 'Hunk', hunkIndex, hunk, hideHeader })
  }
  const after = gaps.find(gap => gap.position === 'after')
  if (after !== undefined) {
    openGap(after)
  }
  return { _tag: 'Blocks', blocks }
}

export const gapTextOf = (gap: RemainingGap): string => {
  if (gap.lineCount === null) {
    return 'More unchanged lines hidden'
  }
  if (gap.lineCount === 0) {
    return 'End of the file'
  }
  return `${gap.lineCount} unchanged ${gap.lineCount === 1 ? 'line' : 'lines'} hidden`
}

const lineWord = (count: number): string => (count === 1 ? 'line' : 'lines')

export const gapActionsOf = (gap: RemainingGap): ReadonlyArray<GapAction> => {
  if (gap.lineCount === 0) {
    return []
  }
  const above = gap.lineBelow === null ? null : `above line ${gap.lineBelow}`
  const below = gap.lineAbove === null ? null : `below line ${gap.lineAbove}`
  if (gap.lineCount === null) {
    return below === null ? [] : [{ action: 'top', label: `Show ${PATCH_GAP_STEP} lines ${below}`, visibleLabel: `Show ${PATCH_GAP_STEP} lines below` }]
  }
  const count = gap.lineCount
  const stepLabel = `Show ${PATCH_GAP_STEP} lines`
  const allLabel = `Show all ${count} lines`
  if (count <= PATCH_GAP_STEP) {
    const word = lineWord(count)
    const visibleLabel = `Show ${count} ${word}`
    if (gap.position === 'before') {
      return gap.lineBelow === null ? [] : [{ action: 'all', label: `Show ${count} ${word} above line ${gap.lineBelow}`, visibleLabel }]
    }
    if (gap.position === 'after') {
      return gap.lineAbove === null ? [] : [{ action: 'all', label: `Show ${count} ${word} below line ${gap.lineAbove}`, visibleLabel }]
    }
    return gap.lineAbove === null || gap.lineBelow === null
      ? []
      : [{ action: 'all', label: `Show ${count} ${word} between line ${gap.lineAbove} and line ${gap.lineBelow}`, visibleLabel }]
  }
  const actions: Array<GapAction> = []
  if (gap.position !== 'before' && below !== null) {
    actions.push({ action: 'top', label: `${stepLabel} ${below}`, visibleLabel: `${stepLabel} below` })
  }
  if (gap.position !== 'after' && above !== null) {
    actions.push({ action: 'bottom', label: `${stepLabel} ${above}`, visibleLabel: `${stepLabel} above` })
  }
  if (count <= PATCH_GAP_ALL_LIMIT) {
    if (gap.position === 'before' && above !== null) {
      actions.push({ action: 'all', label: `${allLabel} ${above}`, visibleLabel: allLabel })
    } else if (gap.position === 'after' && below !== null) {
      actions.push({ action: 'all', label: `${allLabel} ${below}`, visibleLabel: allLabel })
    } else if (gap.position === 'between' && gap.lineAbove !== null && gap.lineBelow !== null) {
      actions.push({
        action: 'all',
        label: `${allLabel} between line ${gap.lineAbove} and line ${gap.lineBelow}`,
        visibleLabel: allLabel,
      })
    }
  }
  return actions
}
