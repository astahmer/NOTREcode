import { assert, describe, it } from '@effect/vitest'
import { ReloadScroll, reloadReadingTtlMs } from '../src/ui/reload-scroll.ts'

const place = { top: -500, messageId: 'm7', offset: -12 }

describe('a thread reading place saved before a page reload', () => {
  it('keeps a thread scrolled away from its newest message, and saves nothing at the bottom', () => {
    const saved = ReloadScroll.saved({ threadId: 't1', place, savedAt: 1000 })
    assert.deepStrictEqual(saved, { threadId: 't1', place, savedAt: 1000 })
    assert.isNull(ReloadScroll.saved({ threadId: 't1', place: { ...place, top: 0 }, savedAt: 1000 }), 'at the newest message: stay pinned')
    assert.isNull(ReloadScroll.saved({ threadId: 't1', place: { ...place, top: -20 }, savedAt: 1000 }), 'inside the follow slack: stay pinned')
    assert.isNull(ReloadScroll.saved({ threadId: '', place, savedAt: 1000 }), 'no thread yet')
  })
  it('restores only the same thread fresh enough after the reload', () => {
    const saved = { threadId: 't1', place, savedAt: 1000 }
    assert.deepStrictEqual(ReloadScroll.restored({ saved, threadId: 't1', now: 1000 + reloadReadingTtlMs - 1 }), place)
    assert.isNull(ReloadScroll.restored({ saved, threadId: 't1', now: 1000 + reloadReadingTtlMs }), 'expired at 60 s')
    assert.isNull(ReloadScroll.restored({ saved, threadId: 't2', now: 2000 }), 'another thread')
    assert.isNull(ReloadScroll.restored({ saved: null, threadId: 't1', now: 2000 }), 'nothing saved')
    assert.isNull(ReloadScroll.restored({ saved: { ...saved, savedAt: 3000 }, threadId: 't1', now: 2000 }), 'a save stamped after now is stale')
  })
})
