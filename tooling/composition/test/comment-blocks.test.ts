import { assert, describe, it } from '@effect/vitest'
import { CompositionGuards } from '../guards.ts'

const lines = (count: number, line: string) => Array.from({ length: count }, () => line)

describe('src/ files hold code, not essays (G10)', () => {
  it('counts a run of comment-only lines, line or block, and a blank or code line ends it', () => {
    const text = [
      ...lines(3, '// short'),
      'const a = 1',
      '/**',
      ...lines(4, ' * long'),
      ' */',
      '',
      ...lines(2, '// split'),
      'const b = 2 // a trailing comment is code',
    ].join('\n')
    assert.deepStrictEqual(CompositionGuards.longCommentBlocks({ text, limit: 3 }), [5])
    assert.deepStrictEqual(CompositionGuards.longCommentBlocks({ text, limit: 6 }), [])
  })
})
