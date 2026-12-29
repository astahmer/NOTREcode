import type { PatchHunk, PatchLine } from './unified-patch.ts'

const MAX_WHITESPACE_LCS_COMPARISONS = 1_000_000

// oxlint-disable-next-line antislop/no-export-bag -- the whitespace diff geometry: side-by-side, diff draw blocks, files view and the diff tests share whitespace stripping, row marking and hunk splitting helpers
export const withoutWhitespace = (text: string): string => text.replaceAll(/\s+/gu, '')

interface WhitespaceHunkLine {
  readonly index: number
  readonly line: PatchLine
}

export type WhitespaceLine =
  | {
      readonly matched: false
      readonly drawnLine: PatchLine
      readonly hunkLines: readonly [WhitespaceHunkLine]
    }
  | {
      readonly matched: true
      readonly drawnLine: PatchLine
      readonly hunkLines: readonly [WhitespaceHunkLine, WhitespaceHunkLine]
    }

export interface WhitespaceHunk {
  readonly header: string
  readonly lines: ReadonlyArray<WhitespaceLine>
  readonly hasChanges: boolean
  readonly whitespaceOnly: boolean
}

export interface WhitespaceSpan {
  readonly first: number
  readonly last: number
}

export const rowMarkedInSpan = (row: WhitespaceLine, span: WhitespaceSpan, endsOnOld: boolean): boolean => {
  const within = (index: number) => index >= span.first && index <= span.last
  if (!row.matched) {
    return within(row.hunkLines[0].index)
  }
  const [removed, added] = row.hunkLines
  return within(added.index) || (endsOnOld && within(removed.index))
}

export const lastMarkedRowOf = (rows: ReadonlyArray<WhitespaceLine>, span: WhitespaceSpan, endsOnOld: boolean): number | null => {
  let last: number | null = null
  for (const [index, row] of rows.entries()) {
    if (rowMarkedInSpan(row, span, endsOnOld)) {
      last = index
    }
  }
  return last
}

export const realRowsOf = (hunk: PatchHunk): ReadonlyArray<WhitespaceLine> =>
  hunk.lines.map((line, index) => ({
    matched: false,
    drawnLine: line,
    hunkLines: [{ index, line }],
  }))

interface Entry {
  readonly line: PatchLine
  readonly index: number
  readonly notes: Array<{ readonly index: number; readonly line: PatchLine }>
}

const entriesOf = (lines: ReadonlyArray<PatchLine>): ReadonlyArray<Entry> => {
  const entries: Array<Entry> = []
  for (const [index, line] of lines.entries()) {
    if (line.kind === 'note' && entries.length > 0) {
      entries.at(-1)?.notes.push({ index, line })
      continue
    }
    entries.push({ line, index, notes: [] })
  }
  return entries
}

const matchEqualStartAndEnd = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): ReadonlyArray<readonly [number, number]> => {
  const start: Array<readonly [number, number]> = []
  let from = 0
  while (from < left.length && from < right.length && left[from] === right[from]) {
    start.push([from, from])
    from += 1
  }
  const end: Array<readonly [number, number]> = []
  let leftAt = left.length - 1
  let rightAt = right.length - 1
  while (leftAt >= from && rightAt >= from && left[leftAt] === right[rightAt]) {
    end.push([leftAt, rightAt])
    leftAt -= 1
    rightAt -= 1
  }
  return [...start, ...end.reverse()]
}

const matchLongestCommonSubsequence = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): ReadonlyArray<readonly [number, number]> => {
  const width = right.length + 1
  const lengths = new Int32Array((left.length + 1) * width)
  for (let leftAt = left.length - 1; leftAt >= 0; leftAt -= 1) {
    for (let rightAt = right.length - 1; rightAt >= 0; rightAt -= 1) {
      lengths[leftAt * width + rightAt] =
        left[leftAt] === right[rightAt]
          ? (lengths[(leftAt + 1) * width + rightAt + 1] ?? 0) + 1
          : Math.max(lengths[(leftAt + 1) * width + rightAt] ?? 0, lengths[leftAt * width + rightAt + 1] ?? 0)
    }
  }
  const pairs: Array<readonly [number, number]> = []
  let leftAt = 0
  let rightAt = 0
  while (leftAt < left.length && rightAt < right.length) {
    if (left[leftAt] === right[rightAt]) {
      pairs.push([leftAt, rightAt])
      leftAt += 1
      rightAt += 1
    } else if ((lengths[(leftAt + 1) * width + rightAt] ?? 0) >= (lengths[leftAt * width + rightAt + 1] ?? 0)) {
      leftAt += 1
    } else {
      rightAt += 1
    }
  }
  return pairs
}

const matchWhitespaceLines = (removed: ReadonlyArray<string>, added: ReadonlyArray<string>): ReadonlyArray<readonly [number, number]> => {
  if (removed.length === 0 || added.length === 0) {
    return []
  }
  const left = removed.map(withoutWhitespace)
  const right = added.map(withoutWhitespace)
  return removed.length * added.length > MAX_WHITESPACE_LCS_COMPARISONS ? matchEqualStartAndEnd(left, right) : matchLongestCommonSubsequence(left, right)
}

const pushLine = (out: Array<WhitespaceLine>, entry: Entry): void => {
  out.push({ matched: false, drawnLine: entry.line, hunkLines: [{ index: entry.index, line: entry.line }] })
  for (const note of entry.notes) {
    out.push({ matched: false, drawnLine: note.line, hunkLines: [{ index: note.index, line: note.line }] })
  }
}

const pushPair = (out: Array<WhitespaceLine>, removed: Entry, added: Entry): void => {
  out.push({
    matched: true,
    drawnLine: { kind: 'context', text: added.line.text, oldLine: removed.line.oldLine, newLine: added.line.newLine },
    hunkLines: [
      { index: removed.index, line: removed.line },
      { index: added.index, line: added.line },
    ],
  })
  for (const note of added.notes) {
    out.push({ matched: false, drawnLine: note.line, hunkLines: [{ index: note.index, line: note.line }] })
  }
}

const pushChangedRun = (out: Array<WhitespaceLine>, run: ReadonlyArray<Entry>): number => {
  const removed = run.filter(entry => entry.line.kind === 'removed')
  const added = run.filter(entry => entry.line.kind === 'added')
  const matches = matchWhitespaceLines(
    removed.map(entry => entry.line.text),
    added.map(entry => entry.line.text),
  )
  const pushAt = (entries: ReadonlyArray<Entry>, at: number): void => {
    const entry = entries[at]
    if (entry !== undefined) {
      pushLine(out, entry)
    }
  }
  let removedAt = 0
  let addedAt = 0
  for (const [leftAt, rightAt] of matches) {
    for (; removedAt < leftAt; removedAt += 1) {
      pushAt(removed, removedAt)
    }
    for (; addedAt < rightAt; addedAt += 1) {
      pushAt(added, addedAt)
    }
    const left = removed[leftAt]
    const right = added[rightAt]
    if (left !== undefined && right !== undefined) {
      pushPair(out, left, right)
    }
    removedAt = leftAt + 1
    addedAt = rightAt + 1
  }
  for (; removedAt < removed.length; removedAt += 1) {
    pushAt(removed, removedAt)
  }
  for (; addedAt < added.length; addedAt += 1) {
    pushAt(added, addedAt)
  }
  return matches.length
}

export const whitespaceHunkOf = (hunk: PatchHunk): WhitespaceHunk => {
  const lines: Array<WhitespaceLine> = []
  let hasChanges = false
  let changed = 0
  let matched = 0
  let run: Array<Entry> = []
  const entries = entriesOf(hunk.lines)
  const flush = () => {
    if (run.length === 0) {
      return
    }
    matched += pushChangedRun(lines, run)
    run = []
  }
  for (const entry of entries) {
    if (entry.line.kind === 'removed' || entry.line.kind === 'added') {
      hasChanges = true
      changed += 1
      run.push(entry)
    } else {
      flush()
      pushLine(lines, entry)
    }
  }
  flush()
  return {
    header: hunk.header,
    lines,
    hasChanges,
    whitespaceOnly: hasChanges && matched * 2 === changed,
  }
}

export const whitespaceHunksOf = (hunks: ReadonlyArray<PatchHunk>): ReadonlyArray<WhitespaceHunk> => hunks.map(whitespaceHunkOf)
