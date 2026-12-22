import { assert, describe, it } from '@effect/vitest'
import type { ThreadCounts } from '../src/facts-contracts.ts'
import { ThreadTally } from '../src/thread-counts.ts'
import { maxActiveSubagents } from '../src/thread-sections.ts'

const counts = (over: Partial<ThreadCounts> = {}): ThreadCounts => ({
  all: 0,
  archived: 0,
  pinned: 0,
  done: 0,
  unread: 0,
  answered: 0,
  working: 0,
  attention: 0,
  settleAfter: 1_000,
  sections: { 'needs-you': 0, pinned: 0, active: 0, failed: 0, idle: 0, done: 0 },
  activeSubagents: [],
  ...over,
})

describe('ThreadTally', () => {
  it('adds every count, and keeps the settle delay of the server that draws the list', () => {
    const sections = { 'needs-you': 1, pinned: 1, active: 1, failed: 1, idle: 1, done: 1 }
    const one = counts({ all: 6, archived: 2, pinned: 1, done: 1, unread: 3, answered: 2, working: 1, attention: 1, sections })
    const merged = ThreadTally.merge(one, [{ ...one, settleAfter: 9 }, one])

    assert.deepStrictEqual(merged, {
      ...counts({ all: 18, archived: 6, pinned: 3, done: 3, unread: 9, answered: 6, working: 3, attention: 3 }),
      sections: { 'needs-you': 3, pinned: 3, active: 3, failed: 3, idle: 3, done: 3 },
    })
    assert.strictEqual(ThreadTally.merge(one, []), one)
  })

  it('names at most as many active subagents as one server does', () => {
    const many = Array.from({ length: 80 }, (_, index) => ({ thread: `t${index}`, ancestors: [] }))
    const merged = ThreadTally.merge(counts({ activeSubagents: many }), [counts({ activeSubagents: many })])
    assert.strictEqual(merged.activeSubagents.length, maxActiveSubagents)
  })
})
