import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestFile } from '../support/pull-request-fixtures.ts'
import {
  anchorBetween,
  anchorBetweenWithinHunk,
  anchorLabel,
  anchorStretchedWithinHunk,
  anchorReaching,
  anchorSpanIn,
  anchorToHunkEdge,
  clampedLineRefInHunks,
  diffLineRefOf,
  draftStandingIn,
  quotedLinesAt,
  refAtHunkEdge,
} from '../../src/domain/diff-placement.ts'
import type { DiffLineRef, ReviewAnchor } from '../../src/domain/pull-request-review.ts'
import { parseUnifiedPatch } from '../../src/domain/unified-patch.ts'

const path = 'src/queue.ts'
const patch = [
  '@@ -1,3 +1,3 @@',
  ' const size = 1',
  '-const open = false',
  '+const open = true',
  ' export { open }',
  '@@ -40 +40 @@',
  '-let last',
  '+let end',
].join('\n')
const lines = parseUnifiedPatch(patch)[0]?.lines ?? []

const old = (line: number): DiffLineRef => ({ side: 'old', line })
const added = (line: number): DiffLineRef => ({ side: 'new', line })
const at = (end: DiffLineRef, start: DiffLineRef | null = null): ReviewAnchor => ({ path, start, end })

describe('diffLineRefOf', () => {
  it('puts a comment on a removed line on the old side, and on any other line on the new one', () => {
    expect(lines.map(diffLineRefOf)).toEqual([added(1), old(2), added(2), added(3)])
  })

  it('gives git’s own notes no place', () => {
    const [hunk] = parseUnifiedPatch('@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file')
    expect(hunk?.lines.map(diffLineRefOf)).toEqual([old(1), added(1), null])
  })
})

describe('anchorSpanIn', () => {
  it('finds the lines from the first to the last, across both sides', () => {
    expect(anchorSpanIn(lines, at(added(2), old(2)))).toEqual({ first: 1, last: 2 })
    expect(anchorSpanIn(lines, at(added(3)))).toEqual({ first: 3, last: 3 })
  })

  it('finds nothing when one end is in another hunk, or the ends are the wrong way round', () => {
    expect(anchorSpanIn(lines, at(added(40), added(1)))).toBeNull()
    expect(anchorSpanIn(lines, at(added(1), added(3)))).toBeNull()
  })
})

describe('anchorReaching', () => {
  it('stretches a comment down or up to a line, and shrinks it back to its first', () => {
    expect(anchorReaching(lines, at(added(1)), added(3))).toEqual(at(added(3), added(1)))
    expect(anchorReaching(lines, at(added(3)), old(2))).toEqual(at(added(3), old(2)))
    expect(anchorReaching(lines, at(added(3), added(1)), added(1))).toEqual(at(added(1)))
  })

  it('reaches no line of another hunk', () => {
    expect(anchorReaching(lines, at(added(1)), added(40))).toBeNull()
  })
})

describe('draftStandingIn', () => {
  const draft = { anchor: at(added(2)), quote: { before: 'const open = false', lines: ['const open = true'], after: 'export { open }' } }

  it('tells a comment whose line is as it was from one whose line changed or left the diff', () => {
    expect(draftStandingIn([makePullRequestFile({ path, patch })], draft)).toBe('placed')
    expect(draftStandingIn([makePullRequestFile({ path, patch: patch.replace('open = true', 'open = null') })], draft)).toBe('changed')
    expect(draftStandingIn([makePullRequestFile({ path, patch: '@@ -40 +40 @@\n-let last\n+let end' })], draft)).toBe('missing')
    expect(draftStandingIn([makePullRequestFile({ path, patch: null })], draft)).toBe('missing')
    expect(draftStandingIn([], draft)).toBe('missing')
  })

  it('marks a comment when any line it covers, or one next to them, reads differently', () => {
    const range = at(added(2), old(2))
    const quote = quotedLinesAt(parseUnifiedPatch(patch), range)
    expect(quote).toEqual({ before: 'const size = 1', lines: ['const open = false', 'const open = true'], after: 'export { open }' })
    const standing = (from: string, to: string) =>
      quote === null ? null : draftStandingIn([makePullRequestFile({ path, patch: patch.replace(from, to) })], { anchor: range, quote })
    expect(standing('', '')).toBe('placed')
    expect(standing('open = false', 'open = null')).toBe('changed')
    expect(standing('size = 1', 'size = 2')).toBe('changed')
    expect(standing('export { open }', 'export { size }')).toBe('changed')
  })

  it('vouches for no draft that kept its last line alone', () => {
    expect(draftStandingIn([makePullRequestFile({ path, patch })], { anchor: at(added(2)), quote: 'const open = true' })).toBe('changed')
  })
})

describe('anchorLabel', () => {
  it('names one line or several, and says which are removed', () => {
    expect([at(added(12)), at(old(3)), at(added(8), added(5)), at(old(8), old(5)), at(added(8), old(5))].map(anchorLabel)).toEqual([
      'line 12',
      'removed line 3',
      'lines 5 to 8',
      'removed lines 5 to 8',
      'lines removed 5 to 8',
    ])
  })
})

describe('anchorBetween and the drag helpers', () => {
  const twoHunks = parseUnifiedPatch(
    [
      '@@ -1,4 +1,4 @@',
      ' const one = 1',
      '-const two = 2',
      '+const two = 20',
      ' const three = 3',
      ' const four = 4',
      '@@ -20,3 +20,3 @@',
      ' const twenty = 20',
      '-const old = 0',
      '+const fresh = 1',
      ' const last = 2',
    ].join('\n'),
  )
  const [firstHunk, secondHunk] = twoHunks
  const first = firstHunk?.lines ?? []
  const second = secondHunk?.lines ?? []
  it('ranges two lines of one hunk in either order, across removed, added and unchanged ends', () => {
    expect(anchorBetween(first, path, old(2), added(4))).toEqual({ path, start: old(2), end: added(4) })
    expect(anchorBetween(first, path, added(4), old(2))).toEqual({ path, start: old(2), end: added(4) })
    expect(anchorBetween(first, path, added(3), added(4))).toEqual({ path, start: added(3), end: added(4) })
    expect(anchorBetween(first, path, old(2), old(2))).toEqual({ path, start: null, end: old(2) })
    expect(anchorBetween(second, path, old(21), added(22))).toEqual({ path, start: old(21), end: added(22) })
  })

  it('keeps a note line out of the ends, at either edge', () => {
    const noted = parseUnifiedPatch('@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file')[0]?.lines ?? []
    expect(anchorBetween(noted, path, old(1), added(1))).toEqual({ path, start: old(1), end: added(1) })
    expect(refAtHunkEdge(noted, 'first')).toEqual(old(1))
    expect(refAtHunkEdge(noted, 'last')).toEqual(added(1))
    expect(anchorToHunkEdge(noted, path, { path, start: null, end: added(1) }, 'last')).toEqual({ path, start: null, end: added(1) })
  })

  it('stretches to the first or last commentable line of a hunk', () => {
    expect(anchorToHunkEdge(first, path, { path, start: null, end: added(4) }, 'first')).toEqual({ path, start: added(1), end: added(4) })
    expect(anchorToHunkEdge(first, path, { path, start: null, end: added(1) }, 'last')).toEqual({ path, start: added(1), end: added(4) })
    expect(anchorToHunkEdge(first, path, { path, start: null, end: added(1) }, 'first')).toEqual({ path, start: null, end: added(1) })
  })

  it('keeps a range that already sits at the hunk edge whole when stretched towards another hunk', () => {
    const wholeFirst = { path, start: added(1), end: added(4) }
    const wholeSecond = { path, start: added(20), end: added(22) }
    expect(anchorStretchedWithinHunk(twoHunks, path, wholeFirst, added(22))).toEqual({ lines: first, anchor: wholeFirst })
    expect(anchorStretchedWithinHunk(twoHunks, path, wholeSecond, added(2))).toEqual({ lines: second, anchor: wholeSecond })
  })

  it('clamps a drag and a stretch to the pressed hunk at both edges when the line is in another hunk', () => {
    expect(clampedLineRefInHunks(twoHunks, added(2), old(21))).toEqual(added(4))
    expect(clampedLineRefInHunks(twoHunks, added(22), added(1))).toEqual(added(20))
    expect(clampedLineRefInHunks(twoHunks, added(22), added(4))).toEqual(added(20))
    expect(anchorBetweenWithinHunk(twoHunks, path, added(2), added(22))).toEqual({ lines: first, anchor: { path, start: added(2), end: added(4) } })
    expect(anchorBetweenWithinHunk(twoHunks, path, added(22), old(2))).toEqual({ lines: second, anchor: { path, start: added(20), end: added(22) } })
    expect(anchorStretchedWithinHunk(twoHunks, path, { path, start: null, end: added(2) }, added(22))).toEqual({
      lines: first,
      anchor: { path, start: added(2), end: added(4) },
    })
    expect(anchorStretchedWithinHunk(twoHunks, path, { path, start: null, end: added(22) }, added(2))).toEqual({
      lines: second,
      anchor: { path, start: added(20), end: added(22) },
    })
    expect(anchorStretchedWithinHunk(twoHunks, path, { path, start: null, end: added(2) }, added(3))).toEqual({
      lines: first,
      anchor: { path, start: added(2), end: added(3) },
    })
  })
})
