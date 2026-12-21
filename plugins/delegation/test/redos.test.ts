import { assert, describe, it } from '@effect/vitest'
import { Redos } from '../src/redos.ts'

/**
 * Owner 2026-12-20: a failed subagent row ("Its run is gone: delegate the task again") stayed red after the coordinator
 * delegated the same task again and it completed. Live rows: "Merge PR 49 (bubblify) ASAP" delegated three times by one
 * coordinator, the first two runs gone, the third completed with its task reworded.
 */
const row = (run: string, title: string, at: number, parent = 'lead') => ({
  parent_thread: parent,
  title,
  created_at: at,
  run_id: run,
  child_thread: `thread-${run}`,
})

describe('a delegation delegated again', () => {
  it('names the newest later delegation of its coordinator under the same title', () => {
    const redos = Redos.of([row('a', 'Merge PR 49', 1), row('b', 'Merge PR 49', 2), row('c', 'Merge PR 49', 3), row('d', 'Fleet', 1)])
    assert.deepStrictEqual(redos.get('a'), { id: 'c', threadId: 'thread-c' })
    assert.deepStrictEqual(redos.get('b'), { id: 'c', threadId: 'thread-c' })
    assert.strictEqual(redos.get('c'), undefined, 'the newest is nobody’s first try')
    assert.strictEqual(redos.get('d'), undefined, 'a title delegated once has no redo')
  })

  it('another coordinator or another title is not a redo', () => {
    const redos = Redos.of([row('a', 'Merge PR 49', 1), row('b', 'Merge PR 49', 2, 'other'), row('c', 'Merge PR 50', 3)])
    assert.strictEqual(redos.size, 0)
  })
})
