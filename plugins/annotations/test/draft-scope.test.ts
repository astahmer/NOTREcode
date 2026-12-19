import { assert, describe, it } from '@effect/vitest'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import { composerChip, selectionLayer } from '../src/ui-metadata.ts'

/**
 * A new thread's page (`scope: draft` until its first send, `threadScope` in thread-regions.ts) has no passage to
 * annotate, so neither the layer nor the chip loads drafts-view on it (lazy loading audit 2026-12-19).
 */
describe('annotations on a new thread', () => {
  it('draw on a thread with turns, not on a draft', () => {
    for (const item of [selectionLayer, composerChip]) {
      assert.isFalse(slotWhenHolds({ when: item.when, params: { threadId: '', scope: 'draft' } }), item.id)
      assert.isTrue(slotWhenHolds({ when: item.when, params: { threadId: 't1' } }), item.id)
    }
  })
})
