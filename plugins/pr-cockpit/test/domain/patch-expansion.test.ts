import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import {
  gapActionsOf,
  gapTextOf,
  PATCH_TEXT_MISMATCH_SENTENCE,
  patchBlocksOf,
  patchGapsOf,
  patchTextMatchesHunks,
  pressGapOpening,
  splitPatchText,
} from '../../src/domain/patch-expansion.ts'
import type { GapOpenings } from '../../src/domain/patch-expansion.ts'
import type { PatchHunk, PatchLine } from '../../src/domain/unified-patch.ts'

const line = (kind: PatchLine['kind'], text: string, oldLine: number | null, newLine: number | null): PatchLine => ({
  kind,
  text,
  oldLine,
  newLine,
})

const hunk = (header: string, lines: ReadonlyArray<PatchLine>): PatchHunk => ({ header, lines })

const multiHunks = [
  hunk('@@ -5,3 +5,4 @@', [
    line('context', 'line 5', 5, 5),
    line('context', 'line 6', 6, 6),
    line('added', 'added 7', null, 7),
    line('context', 'line 7', 7, 8),
  ]),
  hunk('@@ -20,5 +21,5 @@', [
    line('removed', 'old 20', 20, null),
    line('added', 'new 21', null, 21),
    line('context', 'line 21', 21, 22),
    line('context', 'line 22', 22, 23),
    line('context', 'line 23', 23, 24),
    line('context', 'line 24', 24, 25),
  ]),
]

const textFor = (count: number, overrides: Readonly<Record<number, string>> = {}): string =>
  Array.from({ length: count }, (_, index) => overrides[index + 1] ?? `line ${index + 1}`).join('\n')

const numberedHunks = [
  hunk('@@ -2,2 +2,3 @@', [
    line('context', 'line 2', 2, 2),
    line('removed', 'old 3', 3, null),
    line('added', 'new 3', null, 3),
    line('added', 'new 4', null, 4),
  ]),
  hunk('@@ -49,4 +50,4 @@', [
    line('context', 'line 50', 49, 50),
    line('removed', 'old 50', 50, null),
    line('added', 'new 51', null, 51),
    line('context', 'line 52', 51, 52),
    line('context', 'line 53', 52, 53),
  ]),
]

const numberedText = textFor(53, { 3: 'new 3', 4: 'new 4', 50: 'line 50', 51: 'new 51', 52: 'line 52', 53: 'line 53' })

describe('patch expansion', () => {
  it('finds the gaps before, between and after hunks with both line numbers, shifted after additions or deletions', () => {
    const beforeText = patchGapsOf(multiHunks)
    expect(beforeText).toEqual([
      {
        index: 0,
        position: 'before',
        oldFirst: 1,
        oldLast: 4,
        newFirst: 1,
        newLast: 4,
        lineCount: 4,
        hunkAboveIndex: null,
        hunkBelowIndex: 0,
      },
      {
        index: 1,
        position: 'between',
        oldFirst: 8,
        oldLast: 19,
        newFirst: 9,
        newLast: 20,
        lineCount: 12,
        hunkAboveIndex: 0,
        hunkBelowIndex: 1,
      },
      {
        index: 2,
        position: 'after',
        oldFirst: 25,
        oldLast: null,
        newFirst: 26,
        newLast: null,
        lineCount: null,
        hunkAboveIndex: 1,
        hunkBelowIndex: null,
      },
    ])
    expect(patchGapsOf(multiHunks, { newLineCount: 31 })[2]).toEqual({
      index: 2,
      position: 'after',
      oldFirst: 25,
      oldLast: 30,
      newFirst: 26,
      newLast: 31,
      lineCount: 6,
      hunkAboveIndex: 1,
      hunkBelowIndex: null,
    })
    expect(patchGapsOf(multiHunks, { newLineCount: 25 })).toHaveLength(3)
    expect(patchGapsOf(multiHunks, { newLineCount: 25 }).at(-1)).toMatchObject({ position: 'after', lineCount: 0 })
    expect(patchGapsOf(multiHunks, { status: 'added' })).toEqual([])
    expect(patchGapsOf(multiHunks, { status: 'removed' })).toEqual([])
  })

  it('has no gap at the first line, for touching hunks, or after a hunk with fewer than three context lines at the end', () => {
    expect(patchGapsOf([hunk('@@ -1,1 +1,1 @@', [line('context', 'a', 1, 1)])])).toEqual([])
    expect(
      patchGapsOf([
        hunk('@@ -1,3 +1,4 @@', [line('context', 'a', 1, 1), line('context', 'b', 2, 2), line('added', 'c', null, 3), line('context', 'd', 3, 4)]),
        hunk('@@ -4,1 +5,1 @@', [line('context', 'e', 4, 5)]),
      ]),
    ).toEqual([])
    const shortEnd = [
      hunk('@@ -5,4 +5,4 @@', [
        line('context', 'a', 5, 5),
        line('removed', 'b', 6, null),
        line('added', 'c', null, 6),
        line('context', 'd', 7, 7),
        line('context', 'e', 8, 8),
      ]),
    ]
    expect(patchGapsOf(shortEnd)).toEqual([
      { index: 0, position: 'before', oldFirst: 1, oldLast: 4, newFirst: 1, newLast: 4, lineCount: 4, hunkAboveIndex: null, hunkBelowIndex: 0 },
    ])
    const longEnd = [hunk('@@ -5,5 +5,5 @@', [...shortEnd[0]!.lines, line('context', 'f', 9, 9)])]
    expect(patchGapsOf(longEnd).at(-1)).toMatchObject({ position: 'after', lineCount: null, oldFirst: 10, newFirst: 10 })
    expect(patchGapsOf(longEnd, { newLineCount: 9 }).at(-1)).toMatchObject({ position: 'after', lineCount: 0 })
    expect(patchGapsOf(longEnd, { newLineCount: 12 }).at(-1)).toMatchObject({
      position: 'after',
      oldFirst: 10,
      oldLast: 12,
      newFirst: 10,
      newLast: 12,
      lineCount: 3,
    })
  })

  it('keeps both sides shifted after a hunk with only additions or only deletions', () => {
    const addition = [
      hunk('@@ -2,0 +3,2 @@', [line('added', 'x', null, 3), line('added', 'y', null, 4)]),
      hunk('@@ -5,1 +7,1 @@', [line('context', 'z', 5, 7)]),
    ]
    expect(patchGapsOf(addition)).toEqual([
      { index: 0, position: 'before', oldFirst: 1, oldLast: 2, newFirst: 1, newLast: 2, lineCount: 2, hunkAboveIndex: null, hunkBelowIndex: 0 },
      {
        index: 1,
        position: 'between',
        oldFirst: 3,
        oldLast: 4,
        newFirst: 5,
        newLast: 6,
        lineCount: 2,
        hunkAboveIndex: 0,
        hunkBelowIndex: 1,
      },
    ])
    const deletion = [
      hunk('@@ -1,2 +0,0 @@', [line('removed', 'a', 1, null), line('removed', 'b', 2, null)]),
      hunk('@@ -6,1 +4,1 @@', [line('context', 'c', 6, 4)]),
    ]
    expect(patchGapsOf(deletion)).toEqual([
      {
        index: 0,
        position: 'between',
        oldFirst: 3,
        oldLast: 5,
        newFirst: 1,
        newLast: 3,
        lineCount: 3,
        hunkAboveIndex: 0,
        hunkBelowIndex: 1,
      },
    ])
  })

  it('splits text on newlines only, without gaining or losing a line at the end', () => {
    expect(splitPatchText('a\nb\n')).toEqual(['a', 'b'])
    expect(splitPatchText('a\nb')).toEqual(['a', 'b'])
    expect(splitPatchText('')).toEqual([])
    expect(splitPatchText('\n')).toEqual([''])
    const single = [hunk('@@ -1,1 +1,1 @@', [line('context', 'a\r', 1, 1)])]
    expect(patchTextMatchesHunks(single, 'a\r')).toBe(true)
    expect(patchTextMatchesHunks(single, 'a\r\n')).toBe(true)
    expect(patchTextMatchesHunks(single, 'a\n')).toBe(false)
    const addedLast = [hunk('@@ -1,1 +1,2 @@', [line('context', 'a', 1, 1), line('added', 'b', null, 2)])]
    expect(patchTextMatchesHunks(addedLast, 'a\nb')).toBe(true)
    expect(patchTextMatchesHunks(addedLast, 'a\nb\n')).toBe(true)
    expect(patchTextMatchesHunks(addedLast, 'a\n')).toBe(false)
    expect(patchTextMatchesHunks(addedLast, 'a\nb\n\n')).toBe(true)
    expect(patchTextMatchesHunks(addedLast, 'a\nc')).toBe(false)
  })

  it('compares line 1 without a leading byte order mark and draws opened lines without it', () => {
    const first = [hunk('@@ -1,2 +1,2 @@', [line('context', '\uFEFFfirst', 1, 1), line('context', 'second', 2, 2)])]
    expect(patchTextMatchesHunks(first, '\uFEFFfirst\nsecond')).toBe(true)
    expect(patchTextMatchesHunks(first, 'first\nsecond')).toBe(true)
    expect(splitPatchText('\uFEFFa\nb')).toEqual(['a', 'b'])
    const second = [hunk('@@ -2,1 +2,1 @@', [line('context', 'second', 2, 2)])]
    const opened = patchBlocksOf({
      hunks: second,
      text: '\uFEFFfirst\nsecond',
      openings: pressGapOpening({}, 0, 'all'),
    })
    expect(opened._tag).toBe('Blocks')
    if (opened._tag === 'Blocks') {
      const lines = opened.blocks[0]
      expect(lines).toMatchObject({ _tag: 'OpenedLines' })
      if (lines?._tag === 'OpenedLines') {
        expect(lines.lines[0]).toMatchObject({ oldLine: 1, newLine: 1, text: 'first' })
      }
    }
  })

  it('offers no last gap when the new side has no newline at the end, and says End of the file when nothing is below', () => {
    const noNewline = [
      hunk('@@ -1,4 +1,4 @@', [
        line('context', 'a', 1, 1),
        line('context', 'b', 2, 2),
        line('context', 'c', 3, 3),
        line('context', 'd', 4, 4),
        line('note', 'No newline at end of file', null, null),
      ]),
    ]
    expect(patchGapsOf(noNewline)).toEqual([])
    const addedNoNewline = [
      hunk('@@ -1,3 +1,4 @@', [
        line('context', 'a', 1, 1),
        line('context', 'b', 2, 2),
        line('context', 'c', 3, 3),
        line('added', 'd', null, 4),
        line('note', 'No newline at end of file', null, null),
      ]),
    ]
    expect(patchGapsOf(addedNoNewline)).toEqual([])
    const lastHunk = [hunk('@@ -1,4 +1,4 @@', [line('context', 'a', 1, 1), line('context', 'b', 2, 2), line('context', 'c', 3, 3), line('context', 'd', 4, 4)])]
    const ended = patchBlocksOf({ hunks: lastHunk, text: 'a\nb\nc\nd' })
    expect(ended._tag).toBe('Blocks')
    if (ended._tag !== 'Blocks') {
      return
    }
    const last = ended.blocks.at(-1)
    expect(last).toMatchObject({ _tag: 'Gap', gap: { position: 'after', lineCount: 0, lineAbove: 4, lineBelow: null } })
    if (last?._tag === 'Gap') {
      expect(gapTextOf(last.gap)).toBe('End of the file')
      expect(gapActionsOf(last.gap)).toEqual([])
      expect(ended.blocks.slice(0, -1).some(block => block._tag === 'OpenedLines')).toBe(false)
    }
  })

  it('draws gap rows with no reads before text, known counts between hunks and no count on the last gap', () => {
    const result = patchBlocksOf({ hunks: multiHunks, status: 'modified', text: null })
    expect(result._tag).toBe('Blocks')
    if (result._tag !== 'Blocks') {
      return
    }
    expect(result.blocks.map(block => block._tag)).toEqual(['Gap', 'Hunk', 'Gap', 'Hunk', 'Gap'])
    expect(result.blocks[0]).toMatchObject({
      _tag: 'Gap',
      gap: { gapIndex: 0, position: 'before', lineCount: 4, lineAbove: null, lineBelow: 5, oldFirst: 1, newFirst: 1 },
    })
    expect(result.blocks[2]).toMatchObject({
      _tag: 'Gap',
      gap: { gapIndex: 1, position: 'between', lineCount: 12, lineAbove: 8, lineBelow: 21, oldFirst: 8, newFirst: 9 },
    })
    expect(result.blocks[4]).toMatchObject({
      _tag: 'Gap',
      gap: { gapIndex: 2, position: 'after', lineCount: null, lineAbove: 25, lineBelow: null, oldFirst: 25, newFirst: 26 },
    })
    expect(result.blocks[1]).toMatchObject({ _tag: 'Hunk', hunkIndex: 0, hideHeader: false })
    expect(result.blocks[3]).toMatchObject({ _tag: 'Hunk', hunkIndex: 1, hideHeader: false })
  })

  it('checks the patch against the text before showing anything', () => {
    expect(patchBlocksOf({ hunks: numberedHunks, text: numberedText })).toMatchObject({ _tag: 'Blocks' })
    expect(patchBlocksOf({ hunks: numberedHunks, text: numberedText.replace('line 50', 'other 50') })).toEqual({
      _tag: 'Mismatch',
      sentence: PATCH_TEXT_MISMATCH_SENTENCE,
    })
    expect(patchBlocksOf({ hunks: numberedHunks, text: numberedText.replace('new 51', 'new 510') })).toEqual({
      _tag: 'Mismatch',
      sentence: PATCH_TEXT_MISMATCH_SENTENCE,
    })
    expect(patchBlocksOf({ hunks: numberedHunks, text: numberedText.replace('new 4', 'new 44') })).toEqual({
      _tag: 'Mismatch',
      sentence: PATCH_TEXT_MISMATCH_SENTENCE,
    })
  })

  it('opens 20 lines from the top or bottom, opens all, numbers both sides, and hides the next hunk header when the gap is open', () => {
    const noText = patchBlocksOf({ hunks: numberedHunks, text: null })
    expect(noText._tag).toBe('Blocks')
    if (noText._tag !== 'Blocks') {
      return
    }
    const between = noText.blocks[2]
    expect(between).toMatchObject({
      _tag: 'Gap',
      gap: {
        gapIndex: 1,
        position: 'between',
        oldFirst: 4,
        oldLast: 48,
        newFirst: 5,
        newLast: 49,
        lineCount: 45,
        lineAbove: 4,
        lineBelow: 50,
      },
    })
    if (between?._tag !== 'Gap') {
      return
    }
    expect(gapTextOf(between.gap)).toBe('45 unchanged lines hidden')
    expect(gapActionsOf(between.gap)).toEqual([
      { action: 'top', label: 'Show 20 lines below line 4', visibleLabel: 'Show 20 lines below' },
      { action: 'bottom', label: 'Show 20 lines above line 50', visibleLabel: 'Show 20 lines above' },
      { action: 'all', label: 'Show all 45 lines between line 4 and line 50', visibleLabel: 'Show all 45 lines' },
    ])
    for (const action of gapActionsOf(between.gap)) {
      expect(action.label.startsWith(action.visibleLabel)).toBe(true)
    }
    const before = noText.blocks[0]
    if (before?._tag === 'Gap') {
      expect(gapTextOf(before.gap)).toBe('1 unchanged line hidden')
      expect(gapActionsOf(before.gap)).toEqual([{ action: 'all', label: 'Show 1 line above line 2', visibleLabel: 'Show 1 line' }])
    }

    let openings: GapOpenings = pressGapOpening({}, 1, 'top')
    const topEnd = patchBlocksOf({ hunks: numberedHunks, text: numberedText, openings })
    expect(topEnd._tag).toBe('Blocks')
    if (topEnd._tag !== 'Blocks') {
      return
    }
    expect(topEnd.blocks.map(block => block._tag)).toEqual(['Gap', 'Hunk', 'OpenedLines', 'Gap', 'Hunk'])
    const topLines = topEnd.blocks[2]
    expect(topLines).toMatchObject({ _tag: 'OpenedLines', gapIndex: 1, side: 'top' })
    if (topLines?._tag === 'OpenedLines') {
      expect(topLines.lines).toHaveLength(20)
      expect(topLines.lines[0]).toEqual({ kind: 'context', text: 'line 5', oldLine: 4, newLine: 5 })
      expect(topLines.lines[19]).toEqual({ kind: 'context', text: 'line 24', oldLine: 23, newLine: 24 })
    }
    const middle = topEnd.blocks[3]
    expect(middle).toMatchObject({
      _tag: 'Gap',
      gap: { gapIndex: 1, oldFirst: 24, oldLast: 48, newFirst: 25, newLast: 49, lineCount: 25, lineAbove: 24, lineBelow: 50 },
    })
    if (middle?._tag === 'Gap') {
      expect(gapActionsOf(middle.gap)).toEqual([
        { action: 'top', label: 'Show 20 lines below line 24', visibleLabel: 'Show 20 lines below' },
        { action: 'bottom', label: 'Show 20 lines above line 50', visibleLabel: 'Show 20 lines above' },
        { action: 'all', label: 'Show all 25 lines between line 24 and line 50', visibleLabel: 'Show all 25 lines' },
      ])
    }

    openings = pressGapOpening(openings, 1, 'bottom')
    const bothEnd = patchBlocksOf({ hunks: numberedHunks, text: numberedText, openings })
    expect(bothEnd._tag).toBe('Blocks')
    if (bothEnd._tag !== 'Blocks') {
      return
    }
    expect(bothEnd.blocks.map(block => block._tag)).toEqual(['Gap', 'Hunk', 'OpenedLines', 'Gap', 'OpenedLines', 'Hunk'])
    expect(bothEnd.blocks[3]).toMatchObject({
      _tag: 'Gap',
      gap: { oldFirst: 24, oldLast: 28, newFirst: 25, newLast: 29, lineCount: 5, lineAbove: 24, lineBelow: 30 },
    })
    const bottomLines = bothEnd.blocks[4]
    if (bottomLines?._tag === 'OpenedLines') {
      expect(bottomLines.lines).toHaveLength(20)
      expect(bottomLines.lines[0]).toEqual({ kind: 'context', text: 'line 30', oldLine: 29, newLine: 30 })
      expect(bottomLines.lines[19]).toEqual({ kind: 'context', text: 'line 49', oldLine: 48, newLine: 49 })
    }

    const allEnd = patchBlocksOf({ hunks: numberedHunks, text: numberedText, openings: pressGapOpening(openings, 1, 'all') })
    expect(allEnd._tag).toBe('Blocks')
    if (allEnd._tag !== 'Blocks') {
      return
    }
    expect(allEnd.blocks.map(block => block._tag)).toEqual(['Gap', 'Hunk', 'OpenedLines', 'Hunk'])
    expect(allEnd.blocks[1]).toMatchObject({ _tag: 'Hunk', hunkIndex: 0, hideHeader: false })
    expect(allEnd.blocks[3]).toMatchObject({ _tag: 'Hunk', hunkIndex: 1, hideHeader: true })
    const allLines = allEnd.blocks[2]
    if (allLines?._tag === 'OpenedLines') {
      expect(allLines.side).toBe('all')
      expect(allLines.lines).toHaveLength(45)
      expect(allLines.lines[0]).toMatchObject({ oldLine: 4, newLine: 5, text: 'line 5' })
      expect(allLines.lines[44]).toMatchObject({ oldLine: 48, newLine: 49, text: 'line 49' })
    }

    const beforeOpen = patchBlocksOf({ hunks: numberedHunks, text: numberedText, openings: pressGapOpening({}, 0, 'all') })
    expect(beforeOpen._tag).toBe('Blocks')
    if (beforeOpen._tag === 'Blocks') {
      expect(beforeOpen.blocks[0]).toMatchObject({ _tag: 'OpenedLines', gapIndex: 0, side: 'all' })
      expect(beforeOpen.blocks[1]).toMatchObject({ _tag: 'Hunk', hunkIndex: 0, hideHeader: true })
    }
  })

  it('offers no all button over 1,000 hidden lines, and keeps the last gap uncounted until the file is read', () => {
    const wide = [
      hunk('@@ -1,1 +1,1 @@', [line('context', 'a', 1, 1)]),
      hunk('@@ -1003,1 +1003,1 @@', [line('context', 'b', 1003, 1003)]),
      hunk('@@ -1006,4 +1006,4 @@', [
        line('context', 'c', 1006, 1006),
        line('context', 'd', 1007, 1007),
        line('context', 'e', 1008, 1008),
        line('context', 'f', 1009, 1009),
      ]),
    ]
    const result = patchBlocksOf({ hunks: wide, text: null })
    expect(result._tag).toBe('Blocks')
    if (result._tag !== 'Blocks') {
      return
    }
    const middle = result.blocks.find(block => block._tag === 'Gap' && block.gap.lineCount === 1001)
    expect(middle).toMatchObject({ _tag: 'Gap', gap: { position: 'between', lineCount: 1001 } })
    if (middle?._tag === 'Gap') {
      expect(gapActionsOf(middle.gap).map(action => action.action)).toEqual(['top', 'bottom'])
    }
    const last = result.blocks.at(-1)
    expect(last).toMatchObject({ _tag: 'Gap', gap: { position: 'after', lineCount: null, lineAbove: 1009 } })
    if (last?._tag === 'Gap') {
      expect(gapTextOf(last.gap)).not.toContain('100')
      expect(gapActionsOf(last.gap)).toEqual([{ action: 'top', label: 'Show 20 lines below line 1009', visibleLabel: 'Show 20 lines below' }])
    }
  })
})
