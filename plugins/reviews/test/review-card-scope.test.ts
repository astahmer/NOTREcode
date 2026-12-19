import { assert, describe, it } from '@effect/vitest'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import { reviewCardItem } from '../src/ui-metadata.ts'

/**
 * A new thread's page (`scope: draft` until its first send, `threadScope` in thread-regions.ts) has no change to review,
 * so the review card stays off it (lazy loading audit 2026-12-19).
 */
describe('the review card on a new thread', () => {
  it('draws on a thread with turns, not on a draft', () => {
    assert.isFalse(slotWhenHolds({ when: reviewCardItem.when, params: { threadId: '', scope: 'draft' } }))
    assert.isTrue(slotWhenHolds({ when: reviewCardItem.when, params: { threadId: 't1' } }))
  })
})
