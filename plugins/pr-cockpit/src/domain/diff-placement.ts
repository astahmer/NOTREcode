import { Schema } from 'effect'
import type { DiffSide } from './pull-request-activity.ts'
import type { PullRequestFile } from './pull-request-files.ts'
import type { DiffLineRef, ReviewAnchor } from './pull-request-review.ts'
import { parseUnifiedPatch } from './unified-patch.ts'
import type { PatchHunk, PatchLine } from './unified-patch.ts'

// oxlint-disable-next-line antislop/no-export-bag -- the diff anchor geometry seam: side-by-side, file review, line comments, chosen lines and their tests share line keys, anchors, quoted lines and standing helpers
export const diffLineKey = (path: string, ref: DiffLineRef): string => JSON.stringify([path, ref.side, ref.line])

export const diffLineRefOf = (line: PatchLine): DiffLineRef | null => {
  if (line.newLine !== null) {
    return { side: 'new', line: line.newLine }
  }
  return line.oldLine === null ? null : { side: 'old', line: line.oldLine }
}

export const isDiffLineAt = (line: PatchLine, side: DiffSide, number: number): boolean => (side === 'old' ? line.oldLine : line.newLine) === number

const indexOfRef = (lines: ReadonlyArray<PatchLine>, ref: DiffLineRef): number => lines.findIndex(line => isDiffLineAt(line, ref.side, ref.line))

export const anchorSpanIn = (lines: ReadonlyArray<PatchLine>, anchor: ReviewAnchor): { readonly first: number; readonly last: number } | null => {
  const last = indexOfRef(lines, anchor.end)
  const first = anchor.start === null ? last : indexOfRef(lines, anchor.start)
  return first === -1 || last === -1 || first > last ? null : { first, last }
}

export const anchorReaching = (lines: ReadonlyArray<PatchLine>, anchor: ReviewAnchor, ref: DiffLineRef): ReviewAnchor | null => {
  const span = anchorSpanIn(lines, anchor)
  const reached = indexOfRef(lines, ref)
  if (span === null || reached === -1) {
    return null
  }
  const start = anchor.start ?? anchor.end
  if (reached === span.first) {
    return { ...anchor, start: null, end: ref }
  }
  return reached < span.first ? { ...anchor, start: ref } : { ...anchor, start, end: ref }
}

const anchorOfSpan = (lines: ReadonlyArray<PatchLine>, path: string, first: number, last: number): ReviewAnchor | null => {
  const start = diffLineRefOf(lines[first] ?? { kind: 'note', text: '', oldLine: null, newLine: null })
  const end = diffLineRefOf(lines[last] ?? { kind: 'note', text: '', oldLine: null, newLine: null })
  if (start === null || end === null) {
    return null
  }
  return first === last ? { path, start: null, end } : { path, start, end }
}

export const anchorBetween = (lines: ReadonlyArray<PatchLine>, path: string, from: DiffLineRef, to: DiffLineRef): ReviewAnchor | null => {
  const left = indexOfRef(lines, from)
  const right = indexOfRef(lines, to)
  if (left === -1 || right === -1) {
    return null
  }
  return anchorOfSpan(lines, path, Math.min(left, right), Math.max(left, right))
}

const firstLineIndex = (lines: ReadonlyArray<PatchLine>): number => lines.findIndex(line => diffLineRefOf(line) !== null)

const lastLineIndex = (lines: ReadonlyArray<PatchLine>): number => {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (diffLineRefOf(lines[index] ?? { kind: 'note', text: '', oldLine: null, newLine: null }) !== null) {
      return index
    }
  }
  return -1
}

export const anchorToHunkEdge = (lines: ReadonlyArray<PatchLine>, path: string, anchor: ReviewAnchor, edge: 'first' | 'last'): ReviewAnchor | null => {
  const span = anchorSpanIn(lines, anchor)
  if (span === null) {
    return null
  }
  const reached = edge === 'first' ? firstLineIndex(lines) : lastLineIndex(lines)
  if (reached === -1) {
    return null
  }
  const target = edge === 'first' ? anchorOfSpan(lines, path, reached, span.last) : anchorOfSpan(lines, path, span.first, reached)
  if (target === null) {
    return null
  }
  return target
}

export interface AnchorInHunk {
  readonly lines: ReadonlyArray<PatchLine>
  readonly anchor: ReviewAnchor
}

export const anchorStretchedWithinHunk = (hunks: ReadonlyArray<PatchHunk>, path: string, anchor: ReviewAnchor, ref: DiffLineRef): AnchorInHunk | null => {
  for (const [index, hunk] of hunks.entries()) {
    const span = anchorSpanIn(hunk.lines, anchor)
    if (span === null) {
      continue
    }
    const sameHunk = indexOfRef(hunk.lines, ref) !== -1
    const target = sameHunk ? anchorReaching(hunk.lines, anchor, ref) : null
    if (target !== null) {
      return { lines: hunk.lines, anchor: target }
    }
    if (sameHunk) {
      return null
    }
    const toward = hunks.findIndex(other => indexOfRef(other.lines, ref) !== -1)
    if (toward === -1) {
      return null
    }
    const edge = toward < index ? 'first' : 'last'
    const atEdge = anchorToHunkEdge(hunk.lines, path, anchor, edge)
    return atEdge === null ? null : { lines: hunk.lines, anchor: atEdge }
  }
  return null
}

export const anchorBetweenWithinHunk = (hunks: ReadonlyArray<PatchHunk>, path: string, from: DiffLineRef, to: DiffLineRef): AnchorInHunk | null => {
  const fromHunk = hunks.findIndex(hunk => indexOfRef(hunk.lines, from) !== -1)
  const hunk = hunks[fromHunk]
  const reached = clampedLineRefInHunks(hunks, from, to)
  if (hunk === undefined || reached === null) {
    return null
  }
  const anchor = anchorBetween(hunk.lines, path, from, reached)
  return anchor === null ? null : { lines: hunk.lines, anchor }
}

export const refAtHunkEdge = (lines: ReadonlyArray<PatchLine>, edge: 'first' | 'last'): DiffLineRef | null => {
  const index = edge === 'first' ? firstLineIndex(lines) : lastLineIndex(lines)
  const line = index === -1 ? undefined : lines[index]
  return line === undefined ? null : diffLineRefOf(line)
}

export const clampedLineRefInHunks = (hunks: ReadonlyArray<PatchHunk>, from: DiffLineRef, to: DiffLineRef): DiffLineRef | null => {
  const fromHunk = hunks.findIndex(hunk => indexOfRef(hunk.lines, from) !== -1)
  const hunk = hunks[fromHunk]
  if (hunk === undefined) {
    return null
  }
  if (indexOfRef(hunk.lines, to) !== -1) {
    return to
  }
  const toHunk = hunks.findIndex(other => indexOfRef(other.lines, to) !== -1)
  return toHunk === -1 ? null : refAtHunkEdge(hunk.lines, toHunk < fromHunk ? 'first' : 'last')
}

const LinesWithNeighbours = Schema.Struct({
  before: Schema.NullOr(Schema.String),
  lines: Schema.Array(Schema.String),
  after: Schema.NullOr(Schema.String),
})

const QuoteOfOlderDraft = Schema.String

export const QuotedLines = Schema.Union([LinesWithNeighbours, QuoteOfOlderDraft])
export type QuotedLines = typeof QuotedLines.Type

export const anchorInHunks = (hunks: ReadonlyArray<PatchHunk>, anchor: ReviewAnchor) => {
  for (const { lines } of hunks) {
    const span = anchorSpanIn(lines, anchor)
    if (span !== null) {
      return { lines, ...span }
    }
  }
  return null
}

export const quotedLinesAt = (hunks: ReadonlyArray<PatchHunk>, anchor: ReviewAnchor): typeof LinesWithNeighbours.Type | null => {
  const found = anchorInHunks(hunks, anchor)
  if (found === null) {
    return null
  }
  const { lines, first, last } = found
  return {
    before: lines[first - 1]?.text ?? null,
    lines: lines.slice(first, last + 1).map(line => line.text),
    after: lines[last + 1]?.text ?? null,
  }
}

export type DraftStanding = 'placed' | 'changed' | 'missing'

interface PlacedDraft {
  readonly anchor: ReviewAnchor
  readonly quote: QuotedLines
}

export const draftStandingAmong = (hunks: ReadonlyArray<PatchHunk>, draft: PlacedDraft): DraftStanding => {
  const now = quotedLinesAt(hunks, draft.anchor)
  const { quote } = draft
  if (now === null) {
    return 'missing'
  }
  return typeof quote !== 'string' &&
    now.before === quote.before &&
    now.after === quote.after &&
    now.lines.length === quote.lines.length &&
    now.lines.every((line, index) => line === quote.lines[index])
    ? 'placed'
    : 'changed'
}

export const draftStandingIn = (files: ReadonlyArray<PullRequestFile>, draft: PlacedDraft): DraftStanding => {
  const patch = files.find(file => file.path === draft.anchor.path)?.patch ?? null
  return patch === null ? 'missing' : draftStandingAmong(parseUnifiedPatch(patch), draft)
}

const sidedLineLabel = (ref: DiffLineRef) => (ref.side === 'old' ? `removed ${ref.line}` : String(ref.line))

export const anchorLabel = (anchor: Pick<ReviewAnchor, 'start' | 'end'>): string => {
  const { start, end } = anchor
  if (start === null) {
    return end.side === 'old' ? `removed line ${end.line}` : `line ${end.line}`
  }
  return start.side === end.side && end.side === 'old'
    ? `removed lines ${start.line} to ${end.line}`
    : `lines ${sidedLineLabel(start)} to ${sidedLineLabel(end)}`
}
