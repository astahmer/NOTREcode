import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { parseUnifiedPatch } from '../../src/domain/unified-patch.ts'

describe('parseUnifiedPatch', () => {
  it('numbers each line on the sides it is on, hunk by hunk', () => {
    const patch = ['@@ -3,3 +3,4 @@ const queue = () => {', ' first', '-second', '+2nd', '+third', ' ', '@@ -20 +21 @@', '-old', '+new'].join('\n')

    expect(parseUnifiedPatch(patch)).toEqual([
      {
        header: '@@ -3,3 +3,4 @@ const queue = () => {',
        lines: [
          { kind: 'context', text: 'first', oldLine: 3, newLine: 3 },
          { kind: 'removed', text: 'second', oldLine: 4, newLine: null },
          { kind: 'added', text: '2nd', oldLine: null, newLine: 4 },
          { kind: 'added', text: 'third', oldLine: null, newLine: 5 },
          { kind: 'context', text: '', oldLine: 5, newLine: 6 },
        ],
      },
      {
        header: '@@ -20 +21 @@',
        lines: [
          { kind: 'removed', text: 'old', oldLine: 20, newLine: null },
          { kind: 'added', text: 'new', oldLine: null, newLine: 21 },
        ],
      },
    ])
  })

  it('reads lines that look like patch syntax as the file’s own text, and keeps git’s note on a missing newline', () => {
    const patch = ['@@ -1,2 +1,2 @@', '--- a comment', '+++ counter', ' @@ -9 +9 @@', String.raw`\ No newline at end of file`].join('\n')

    expect(parseUnifiedPatch(patch)[0]?.lines.map(line => [line.kind, line.text])).toEqual([
      ['removed', '-- a comment'],
      ['added', '++ counter'],
      ['context', '@@ -9 +9 @@'],
      ['note', 'No newline at end of file'],
    ])
  })
})
