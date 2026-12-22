// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { BandFolds } from '../src/band-folds.ts'

/**
 * A band above the composer is mounted again at every turn's end, at each new run and on every redraw (owner 2026-12-22:
 * "a band the person folded opens again by itself seconds later"). The fold is kept per panel, per thread and per band.
 */
describe('the fold a person leaves a band in', () => {
  it('keeps a fold the person chose, and nothing for a band they never folded', () => {
    globalThis.localStorage.clear()
    const queue = { panel: 'p1', thread: 't1', band: 'queue' }
    assert.isNull(BandFolds.kept(queue), 'a band nobody folded keeps its own default')
    BandFolds.keep(queue, true)
    assert.isTrue(BandFolds.kept(queue), 'the fold survives a remount, a new run and a reload')
    BandFolds.keep(queue, false)
    assert.isFalse(BandFolds.kept(queue), 'opening it again is kept too')
  })

  it('keeps two panels of one thread apart, and two threads apart, and two bands apart', () => {
    globalThis.localStorage.clear()
    BandFolds.keep({ panel: 'p1', thread: 't1', band: 'subagents' }, true)
    assert.isNull(BandFolds.kept({ panel: 'p2', thread: 't1', band: 'subagents' }), 'the other panel of the same thread stays open')
    assert.isNull(BandFolds.kept({ panel: 'p1', thread: 't2', band: 'subagents' }), 'another thread stays open')
    assert.isNull(BandFolds.kept({ panel: 'p1', thread: 't1', band: 'queue' }), 'the queue of the same thread and panel stays open')
  })

  it('keeps two runs of one thread apart, so a finished turn folds without folding the live list', () => {
    globalThis.localStorage.clear()
    const live = { panel: 'p1', thread: 't1', band: 'subagents' }
    BandFolds.keep({ ...live, turn: 'run-1' }, true)
    assert.isNull(BandFolds.kept(live), 'the live list of that thread stays open')
    assert.isNull(BandFolds.kept({ ...live, turn: 'run-2' }), "another turn's list stays open")
    assert.isTrue(BandFolds.kept({ ...live, turn: 'run-1' }), 'the turn that was folded stays folded')
  })

  // Parent review 2026-12-22: a key per panel, thread, band and now run would grow for ever in a long-lived browser.
  it('stops at a few hundred folds and drops the oldest first', () => {
    globalThis.localStorage.clear()
    const place = (index: number) => ({ panel: 'p1', thread: 't1', band: 'subagents', turn: `run-${String(index)}` })
    const written = BandFolds.cap + 20
    for (let index = 0; index < written; index += 1) BandFolds.keep(place(index), true)
    assert.isNull(BandFolds.kept(place(0)), 'the oldest fold is gone')
    assert.isNull(BandFolds.kept(place(written - BandFolds.cap - 1)), 'everything before the cap is gone')
    assert.isTrue(BandFolds.kept(place(written - BandFolds.cap)), 'the store holds exactly its cap')
    assert.isTrue(BandFolds.kept(place(written - 1)), 'the newest fold stays')
  })

  it('reads back what an earlier page kept, since it lives in this browser', () => {
    globalThis.localStorage.clear()
    BandFolds.keep({ panel: 'p1', thread: 't1', band: 'goal' }, true)
    // Another page of the same browser: a fresh read on the stored value, not on memory of this module.
    const stored = globalThis.localStorage.getItem('notrecode.band-folds') ?? ''
    assert.include(stored, 'true', 'the fold is written where a reload finds it')
    assert.isTrue(BandFolds.kept({ panel: 'p1', thread: 't1', band: 'goal' }))
  })
})
