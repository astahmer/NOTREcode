import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { parseUnifiedPatch } from '../../src/domain/unified-patch.ts'
import type { PatchHunk, PatchLine } from '../../src/domain/unified-patch.ts'
import { sideBySideRowsOf, sideBySideSingleColumnOf } from '../../src/domain/side-by-side.ts'
import { realRowsOf, whitespaceHunkOf } from '../../src/domain/whitespace-changes.ts'

const hunkOf = (body: string): PatchHunk => {
  const [hunk] = parseUnifiedPatch(`@@ -1,200 +1,200 @@\n${body}`)
  if (hunk === undefined) {
    throw new Error('expected a hunk')
  }
  return hunk
}

const cells = (rows: ReturnType<typeof sideBySideRowsOf>) =>
  rows.map(row => [
    row.kind,
    row.left.visual,
    row.left.line?.oldLine ?? null,
    row.left.line?.text ?? null,
    row.right.visual,
    row.right.line?.newLine ?? null,
    row.right.line?.text ?? null,
  ])

describe('side by side rows', () => {
  it('puts unchanged lines on both sides and pairs removed and added lines with empty leftovers', () => {
    const hunk = hunkOf(' above\n-old one\n-old two\n+new one\n+new two\n+new three\n below')
    const rows = sideBySideRowsOf(realRowsOf(hunk))
    expect(cells(rows)).toEqual([
      ['unchanged', 'context', 1, 'above', 'context', 1, 'above'],
      ['changed', 'removed', 2, 'old one', 'added', 2, 'new one'],
      ['changed', 'removed', 3, 'old two', 'added', 3, 'new two'],
      ['changed', 'empty', null, null, 'added', 4, 'new three'],
      ['unchanged', 'context', 4, 'below', 'context', 5, 'below'],
    ])
    expect(rows[0]?.left.pointer).toEqual({ side: 'new', line: 1 })
    expect(rows[0]?.right.pointer).toEqual({ side: 'new', line: 1 })
    expect(rows[1]?.left.pointer).toEqual({ side: 'old', line: 2 })
    expect(rows[1]?.right.pointer).toEqual({ side: 'new', line: 2 })
    expect(rows[3]?.left).toMatchObject({ visual: 'empty', line: null, pointer: null, sourceRow: null })
    expect(rows.map(row => row.sourceRows)).toEqual([[0], [1, 3], [2, 4], [5], [6]])
  })

  it('draws a hidden whitespace pair with the old text on the left, the new text on the right, both unchanged', () => {
    const hunk = hunkOf(' top\n-  const open = false\n+const open = false\n bottom')
    const rows = sideBySideRowsOf(whitespaceHunkOf(hunk).lines)
    expect(cells(rows)).toEqual([
      ['unchanged', 'context', 1, 'top', 'context', 1, 'top'],
      ['unchanged', 'context', 2, '  const open = false', 'context', 2, 'const open = false'],
      ['unchanged', 'context', 3, 'bottom', 'context', 3, 'bottom'],
    ])
    expect(rows[1]?.left.pointer).toEqual({ side: 'new', line: 2 })
    expect(rows[1]?.right.pointer).toEqual({ side: 'new', line: 2 })
  })

  it('keeps a newline note on its own side', () => {
    const removed = hunkOf('-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file')
    expect(cells(sideBySideRowsOf(whitespaceHunkOf(removed).lines))).toEqual([
      ['changed', 'removed', 1, 'old', 'added', 1, 'new'],
      ['note', 'note', null, 'No newline at end of file', 'empty', null, null],
      ['note', 'empty', null, null, 'note', null, 'No newline at end of file'],
    ])
    const added = hunkOf('+new\n\\ No newline at end of file')
    expect(cells(sideBySideRowsOf(realRowsOf(added)))).toEqual([
      ['changed', 'empty', null, null, 'added', 1, 'new'],
      ['note', 'empty', null, null, 'note', null, 'No newline at end of file'],
    ])
  })

  it('draws expanded unchanged lines on both sides', () => {
    const lines: ReadonlyArray<PatchLine> = [
      { kind: 'context', text: 'const one = 1', oldLine: 10, newLine: 10 },
      { kind: 'context', text: 'const two = 2', oldLine: 11, newLine: 11 },
    ]
    const rows = sideBySideRowsOf(realRowsOf({ header: '@@ -10,2 +10,2 @@', lines }))
    expect(cells(rows)).toEqual([
      ['unchanged', 'context', 10, 'const one = 1', 'context', 10, 'const one = 1'],
      ['unchanged', 'context', 11, 'const two = 2', 'context', 11, 'const two = 2'],
    ])
    expect(rows.every(row => row.left.pointer?.side === 'new' && row.right.pointer?.side === 'new')).toBe(true)
  })

  it('uses one column for a file with only added or only removed lines', () => {
    const added = hunkOf('+one\n+two')
    const removed = hunkOf('-one\n-two')
    const mixed = hunkOf('-one\n+two')
    expect(sideBySideSingleColumnOf([added])).toBe('new')
    expect(sideBySideSingleColumnOf([removed])).toBe('old')
    expect(sideBySideSingleColumnOf([mixed])).toBeNull()
    expect(sideBySideSingleColumnOf([removed, added])).toBeNull()
  })

  it('reads old lines from the left column and new lines from the right in order for generated hunks', () => {
    for (let trial = 0; trial < 120; trial += 1) {
      const lines: Array<PatchLine> = []
      let oldLine = 1
      let newLine = 1
      let lastKind: PatchLine['kind'] = 'context'
      const count = 4 + (trial % 18)
      for (let at = 0; at < count; at += 1) {
        const pick = (trial * 17 + at * 23) % 11
        if ((pick === 0 || pick === 6) && lastKind !== 'note') {
          lines.push({ kind: 'note', text: 'No newline at end of file', oldLine: null, newLine: null })
          lastKind = 'note'
        } else if (pick < 3) {
          lines.push({ kind: 'removed', text: `old ${oldLine}`, oldLine, newLine: null })
          oldLine += 1
          lastKind = 'removed'
        } else if (pick < 6) {
          lines.push({ kind: 'added', text: `new ${newLine}`, oldLine: null, newLine })
          newLine += 1
          lastKind = 'added'
        } else if (pick < 9) {
          lines.push({ kind: 'removed', text: `  pair ${oldLine}`, oldLine, newLine: null }, { kind: 'added', text: `pair ${newLine}`, oldLine: null, newLine })
          oldLine += 1
          newLine += 1
          lastKind = 'added'
        } else {
          lines.push({ kind: 'context', text: `same ${oldLine}`, oldLine, newLine })
          oldLine += 1
          newLine += 1
          lastKind = 'context'
        }
      }
      const hunk: PatchHunk = { header: '@@ -1,200 +1,200 @@', lines }
      const expectedOld = lines.flatMap(line => (line.oldLine === null ? [] : [[line.oldLine, line.text] as const]))
      const expectedNew = lines.flatMap(line => (line.newLine === null ? [] : [[line.newLine, line.text] as const]))
      for (const rows of [realRowsOf(hunk), whitespaceHunkOf(hunk).lines]) {
        const side = sideBySideRowsOf(rows)
        const old = side.flatMap(row =>
          row.left.line === null || row.left.visual === 'note' || row.left.line.oldLine === null ? [] : [[row.left.line.oldLine, row.left.line.text] as const],
        )
        const next = side.flatMap(row =>
          row.right.line === null || row.right.visual === 'note' || row.right.line.newLine === null
            ? []
            : [[row.right.line.newLine, row.right.line.text] as const],
        )
        expect(old).toEqual(expectedOld)
        expect(next).toEqual(expectedNew)
      }
    }
  })
})
