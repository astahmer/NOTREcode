import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { viewedCount, viewedStateOf } from '../../src/domain/pull-request-viewed-files.ts'

describe('viewedStateOf', () => {
  it('answers the stored state and takes a missing path as unviewed', () => {
    const states = { 'src/a.ts': 'viewed', 'src/b.ts': 'changed-since-viewed', 'src/with space.ts': 'unviewed' } as const

    expect(viewedStateOf(states, 'src/a.ts')).toBe('viewed')
    expect(viewedStateOf(states, 'src/b.ts')).toBe('changed-since-viewed')
    expect(viewedStateOf(states, 'src/with space.ts')).toBe('unviewed')
    expect(viewedStateOf(states, 'src/missing.ts')).toBe('unviewed')
  })
})

describe('viewedCount', () => {
  it('counts only the listed files marked viewed, leaving changed-since-viewed and paths without a state out', () => {
    const files = [{ path: 'src/a.ts' }, { path: 'src/b.ts' }, { path: 'src/c.ts' }, { path: 'src/d d.ts' }]
    const states = {
      'src/a.ts': 'viewed',
      'src/b.ts': 'changed-since-viewed',
      'src/c.ts': 'unviewed',
      'src/d d.ts': 'viewed',
    } as const

    expect(viewedCount(files, states)).toEqual({ viewed: 2, total: 4 })
  })
})
