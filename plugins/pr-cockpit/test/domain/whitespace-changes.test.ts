import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { parseUnifiedPatch } from '../../src/domain/unified-patch.ts'
import type { PatchHunk, PatchLine } from '../../src/domain/unified-patch.ts'
import { lastMarkedRowOf, realRowsOf, rowMarkedInSpan, whitespaceHunkOf, whitespaceHunksOf, withoutWhitespace } from '../../src/domain/whitespace-changes.ts'

const hunkOf = (body: string): PatchHunk => {
  const [hunk] = parseUnifiedPatch(`@@ -1,100 +1,100 @@\n${body}`)
  if (hunk === undefined) {
    throw new Error('expected a hunk')
  }
  return hunk
}

const displayOf = (body: string) => whitespaceHunkOf(hunkOf(body))
const newSideOf = (lines: ReadonlyArray<PatchLine>): ReadonlyArray<string> => lines.flatMap(line => (line.newLine === null ? [] : [line.text]))

describe('whitespace changes', () => {
  it('draws an indentation change as one unchanged line with the new text and both numbers', () => {
    const hunk = displayOf(' const before = 1\n-    const value = 2\n+  const value = 2\n const after = 3')
    expect(hunk.whitespaceOnly).toBe(true)
    expect(hunk.lines.map(entry => [entry.drawnLine.kind, entry.drawnLine.oldLine, entry.drawnLine.newLine, entry.drawnLine.text, entry.matched])).toEqual([
      ['context', 1, 1, 'const before = 1', false],
      ['context', 2, 2, '  const value = 2', true],
      ['context', 3, 3, 'const after = 3', false],
    ])
    expect(hunk.lines[1]?.hunkLines.map(({ line }) => [line.kind, line.text])).toEqual([
      ['removed', '    const value = 2'],
      ['added', '  const value = 2'],
    ])
  })

  it('matches tabs against spaces', () => {
    const hunk = displayOf('-\t\treturn value\n+\t   return value')
    expect(hunk.whitespaceOnly).toBe(true)
    expect(hunk.lines).toHaveLength(1)
    expect(hunk.lines[0]?.matched).toBe(true)
    expect(hunk.lines[0]?.drawnLine).toMatchObject({ kind: 'context', oldLine: 1, newLine: 1, text: '\t   return value' })
  })

  it('keeps a moved and edited line as a removal and an addition beside an unchanged moved line', () => {
    const hunk = displayOf('-alpha\n-beta\n+beta\n+alpha edited')
    expect(hunk.whitespaceOnly).toBe(false)
    expect(hunk.lines.map(entry => [entry.drawnLine.kind, entry.drawnLine.text, entry.matched])).toEqual([
      ['removed', 'alpha', false],
      ['context', 'beta', true],
      ['added', 'alpha edited', false],
    ])
  })

  it('keeps an added or removed blank line as a change', () => {
    const added = displayOf(' const a = 1\n+')
    expect(added.whitespaceOnly).toBe(false)
    expect(added.lines.map(entry => [entry.drawnLine.kind, entry.drawnLine.text, entry.drawnLine.oldLine, entry.drawnLine.newLine])).toEqual([
      ['context', 'const a = 1', 1, 1],
      ['added', '', null, 2],
    ])
    const removed = displayOf('-')
    expect(removed.whitespaceOnly).toBe(false)
    expect(removed.lines.map(entry => [entry.drawnLine.kind, entry.drawnLine.oldLine])).toEqual([['removed', 1]])
  })

  it('pairs several lines around an insertion between them, keeping numbers rising on both sides', () => {
    const hunk = displayOf("-  init()\n-run()\n+init()\n+log('start')\n+run()")
    expect(hunk.whitespaceOnly).toBe(false)
    expect(hunk.lines.map(entry => [entry.drawnLine.kind, entry.drawnLine.oldLine, entry.drawnLine.newLine, entry.drawnLine.text, entry.matched])).toEqual([
      ['context', 1, 1, 'init()', true],
      ['added', null, 2, "log('start')", false],
      ['context', 2, 3, 'run()', true],
    ])
  })

  it('matches pairs at both edges of a hunk', () => {
    const hunk = displayOf('-  first\n+ first\n-old\n+old')
    expect(hunk.whitespaceOnly).toBe(true)
    expect(hunk.lines.map(entry => [entry.drawnLine.oldLine, entry.drawnLine.newLine, entry.drawnLine.text, entry.matched])).toEqual([
      [1, 1, ' first', true],
      [2, 2, 'old', true],
    ])
  })

  it('keeps one newline note on a matched pair and still pairs the line', () => {
    const hunk = displayOf('-old\n\\ No newline at end of file\n+old \n\\ No newline at end of file')
    expect(hunk.whitespaceOnly).toBe(true)
    expect(hunk.lines.map(entry => [entry.drawnLine.kind, entry.drawnLine.text, entry.matched])).toEqual([
      ['context', 'old ', true],
      ['note', 'No newline at end of file', false],
    ])
  })

  it('pairs carriage-return lines against plain newlines', () => {
    const [hunk] = parseUnifiedPatch('@@ -1 +1 @@\n-old line\r\n+old line\n')
    expect(hunk).toBeDefined()
    const transformed = whitespaceHunkOf(hunk!)
    expect(transformed.whitespaceOnly).toBe(true)
    expect(transformed.lines).toHaveLength(1)
    expect(transformed.lines[0]?.drawnLine).toMatchObject({ kind: 'context', oldLine: 1, newLine: 1, text: 'old line' })
    expect(withoutWhitespace(' old line\r')).toBe('oldline')
  })

  it('matches only the equal start and end of a run above the comparison bound', () => {
    const removed = Array.from({ length: 1001 }, (_, index) => {
      if (index === 500) {
        return '-  target'
      }
      if (index === 400) {
        return '-left-a'
      }
      if (index === 600) {
        return '-left-b'
      }
      return `-line ${index}`
    })
    const added = Array.from({ length: 1001 }, (_, index) => {
      if (index === 500) {
        return '+    target'
      }
      if (index === 400) {
        return '+right-a'
      }
      if (index === 600) {
        return '+right-b'
      }
      return `+line ${index}`
    })
    const hunk = displayOf([...removed, ...added].join('\n'))
    expect(hunk.whitespaceOnly).toBe(false)
    expect(hunk.lines.filter(entry => entry.matched)).toHaveLength(800)
    expect(hunk.lines.filter(entry => entry.drawnLine.oldLine === 501 || entry.drawnLine.newLine === 501).map(entry => entry.drawnLine.kind)).toEqual([
      'removed',
      'added',
    ])
    expect(
      hunk.lines
        .filter(
          entry =>
            entry.drawnLine.text === '  target' ||
            entry.drawnLine.text === '    target' ||
            entry.drawnLine.text === 'left-a' ||
            entry.drawnLine.text === 'right-a',
        )
        .map(entry => [entry.drawnLine.kind, entry.matched]),
    ).toEqual([
      ['removed', false],
      ['removed', false],
      ['added', false],
      ['added', false],
    ])
  })

  it('keeps the new side text and numbers rising in generated hunks with the option on', () => {
    const texts = ['', '  x = 1', '\tx = 1', 'x = 1', '  y()', '\ty()', 'z', '  z', 'w']
    for (let trial = 0; trial < 40; trial += 1) {
      const removed = Array.from({ length: trial % 7 }, (_, index) => texts[(trial + index) % texts.length] ?? '')
      const added = Array.from({ length: (trial * 3) % 8 }, (_, index) => texts[(trial * 2 + index) % texts.length] ?? '')
      const contextBefore = trial % 2 === 0 ? [' const before = 1'] : []
      const contextAfter = trial % 3 === 0 ? [' const after = 1'] : []
      const note = trial % 5 === 0 && added.length > 0 ? [String.raw`\ No newline at end of file`] : []
      const hunk = hunkOf([...contextBefore, ...removed.map(text => `-${text}`), ...added.map(text => `+${text}`), ...note, ...contextAfter].join('\n'))
      const transformed = whitespaceHunkOf(hunk)
      const changed = hunk.lines.filter(line => line.kind === 'removed' || line.kind === 'added')
      const realAppearances = new Map<PatchLine, number>()
      for (const entry of transformed.lines) {
        for (const { line } of entry.hunkLines) {
          realAppearances.set(line, (realAppearances.get(line) ?? 0) + 1)
        }
      }
      for (const line of changed) {
        expect(realAppearances.get(line)).toBe(1)
      }
      for (const entry of transformed.lines) {
        if (entry.matched) {
          expect(entry.hunkLines).toHaveLength(2)
          expect(withoutWhitespace(entry.hunkLines[0].line.text)).toBe(withoutWhitespace(entry.hunkLines[1].line.text))
        }
      }
      const oldNumbers = transformed.lines.flatMap(entry => (entry.drawnLine.oldLine === null ? [] : [entry.drawnLine.oldLine]))
      const newNumbers = transformed.lines.flatMap(entry => (entry.drawnLine.newLine === null ? [] : [entry.drawnLine.newLine]))
      expect(oldNumbers).toEqual([...oldNumbers].sort((left, right) => left - right))
      expect(newNumbers).toEqual([...newNumbers].sort((left, right) => left - right))
      expect(newSideOf(transformed.lines.map(entry => entry.drawnLine))).toEqual(newSideOf(hunk.lines))
    }
  })

  it('computes every hunk of a file', () => {
    const hunks = parseUnifiedPatch('@@ -1 +1 @@\n-a\n+a \n@@ -10 +10 @@\n-b\n+c')
    const transformed = whitespaceHunksOf(hunks)
    expect(transformed.map(hunk => [hunk.header, hunk.whitespaceOnly, hunk.lines.length])).toEqual([
      ['@@ -1 +1 @@', true, 1],
      ['@@ -10 +10 @@', false, 2],
    ])
  })

  it('draws every line of a real hunk as its own row', () => {
    const hunk = hunkOf(' const above = 1\n-  one\n+one')
    expect(realRowsOf(hunk).map(row => [row.drawnLine.kind, row.matched, row.hunkLines.map(({ index, line }) => [index, line.kind])])).toEqual([
      ['context', false, [[0, 'context']]],
      ['removed', false, [[1, 'removed']]],
      ['added', false, [[2, 'added']]],
    ])
  })

  it('marks a pair by its new side, or by its old side only when the range ends on the old side', () => {
    const hunk = displayOf(' const above = 1\n-  one\n+one\n-  two\n+two\n const keep = 1\n-flag\n+flag 2')
    const [above, first, second, , removedFlag] = hunk.lines
    expect(above?.matched).toBe(false)
    expect(first?.matched).toBe(true)
    expect(second?.matched).toBe(true)
    expect(rowMarkedInSpan(above!, { first: 0, last: 3 }, false)).toBe(true)
    expect(rowMarkedInSpan(first!, { first: 0, last: 3 }, false)).toBe(true)
    expect(rowMarkedInSpan(second!, { first: 0, last: 3 }, false)).toBe(false)
    expect(rowMarkedInSpan(second!, { first: 0, last: 3 }, true)).toBe(true)
    expect(rowMarkedInSpan(first!, { first: 0, last: 2 }, true)).toBe(true)
    expect(rowMarkedInSpan(removedFlag!, { first: 5, last: 6 }, false)).toBe(true)
    expect(rowMarkedInSpan(removedFlag!, { first: 0, last: 4 }, false)).toBe(false)
  })

  it('finds the last marked row as drawn, never the row holding the last real line when later rows are marked', () => {
    const hunk = displayOf(' const above = 1\n-  alpha\n-beta\n+gamma\n+alpha')
    expect(hunk.lines.map(row => [row.drawnLine.kind, row.drawnLine.text, row.matched])).toEqual([
      ['context', 'const above = 1', false],
      ['added', 'gamma', false],
      ['context', 'alpha', true],
      ['removed', 'beta', false],
    ])
    expect(lastMarkedRowOf(hunk.lines, { first: 0, last: 4 }, false)).toBe(3)
    expect(lastMarkedRowOf(hunk.lines, { first: 2, last: 4 }, false)).toBe(3)
    expect(lastMarkedRowOf(hunk.lines, { first: 3, last: 3 }, false)).toBe(1)
    expect(lastMarkedRowOf(hunk.lines, { first: 5, last: 6 }, false)).toBeNull()
  })
})
