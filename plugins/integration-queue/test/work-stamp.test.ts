import { assert, describe, it } from '@effect/vitest'
import { WorkStamp } from '../src/work-stamp.ts'

/**
 * WH25 (plans/work/work-hierarchy.md): a landed revision that names no work gets `Work-Item:` from the queuing thread's
 * links, so `workstream.recap` stops listing it unattributed. These are the text rules the queue and the lander share.
 */

describe('WorkStamp', () => {
  it('appends Work-Item to a trailer block, or after a blank line, and never to a message that names its work', () => {
    assert.strictEqual(WorkStamp.stamp('fix: x\n\nwhy\n\nChangelog: none\n', ['bbbb0002']), 'fix: x\n\nwhy\n\nChangelog: none\nWork-Item: bbbb0002\n')
    assert.strictEqual(
      WorkStamp.stamp('fix: x\n\nwhy it changed\n', ['bbbb0002', 'cccc0003']),
      'fix: x\n\nwhy it changed\n\nWork-Item: bbbb0002\nWork-Item: cccc0003\n',
    )
    assert.strictEqual(WorkStamp.stamp('fix: x\n', ['bbbb0002']), 'fix: x\n\nWork-Item: bbbb0002\n')
    assert.strictEqual(WorkStamp.stamp('fix: x\n\nWork-Done: cccc0003\n', ['bbbb0002']), 'fix: x\n\nWork-Done: cccc0003\n')
    assert.strictEqual(WorkStamp.stamp('fix: x\n', ['not an id', 'IIII0000']), 'fix: x\n')
    assert.isFalse(WorkStamp.names('fix: x\n\nWork-Done: \n'))
  })

  it('carries ids per branch through the sidecar and one shell-safe env word', () => {
    assert.deepStrictEqual(WorkStamp.read(WorkStamp.write(['bbbb0002', 'bbbb0002', 'bad', 'cccc0003'])), ['bbbb0002', 'cccc0003'])
    const env = WorkStamp.env([
      { branch: "l-r1/it's", items: ['bbbb0002', 'cccc0003'] },
      { branch: 'l-r2', items: [] },
    ])
    assert.strictEqual(env, "LAND_WORK_ITEMS='l-r1%2Fit%27s=bbbb0002,cccc0003' ")
    const value = env.slice("LAND_WORK_ITEMS='".length, -2)
    assert.deepStrictEqual(WorkStamp.itemsOf(value, "l-r1/it's"), ['bbbb0002', 'cccc0003'])
    assert.deepStrictEqual(WorkStamp.itemsOf(value, 'l-r2'), [])
    assert.strictEqual(WorkStamp.env([{ branch: 'l-r2', items: [] }]), '')
  })
})
