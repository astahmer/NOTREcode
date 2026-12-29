import { assert, describe, it } from '@effect/vitest'
import { afterEach, beforeEach, vi } from 'vitest'
import { restAfter, scrollMotion } from '../src/ui/scroll-motion.ts'

/**
 * The one source of truth for "the thread is being scrolled": a moving finger, a wheel, a thumb or a scroll key starts
 * it; a programmatic scroll write starts nothing; a jump's `notrecode-reader-sent` ends it at once.
 */

interface EventProps {
  readonly touches?: ReadonlyArray<unknown>
  readonly key?: string
  readonly pointerType?: string
  readonly deltaY?: number
}

const fire = (target: EventTarget, type: string, props: EventProps = {}) => {
  const event = new Event(type)
  Object.assign(event, props)
  target.dispatchEvent(event)
}

describe('the thread scroll motion', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    scrollMotion.rest()
  })
  afterEach(() => {
    scrollMotion.rest()
    vi.useRealTimers()
  })

  it('starts on a moving finger, holds while it is down, and rests after it lifts', () => {
    const box = new EventTarget()
    const rested: Array<boolean> = []
    const stop = scrollMotion.watch(box, moved => rested.push(moved))
    fire(box, 'touchstart', { touches: [{}] })
    assert.isFalse(scrollMotion.isMoving(), 'a tap is not a scroll')
    fire(box, 'touchmove', { touches: [{}] })
    assert.isTrue(scrollMotion.isMoving())
    vi.advanceTimersByTime(500)
    assert.isTrue(scrollMotion.isMoving(), 'a finger still down holds the motion')
    assert.deepStrictEqual(rested, [])

    fire(box, 'touchend', { touches: [] })
    vi.advanceTimersByTime(1)
    assert.isFalse(scrollMotion.isMoving(), 'no finger down and no scroll for the whole rest delay already')
    assert.deepStrictEqual(rested, [true])
    stop()
  })

  it('keeps moving through momentum after the finger lifts, until no scroll for the rest delay', () => {
    const box = new EventTarget()
    scrollMotion.watch(box)
    fire(box, 'touchstart', { touches: [{}] })
    fire(box, 'touchmove', { touches: [{}] })
    fire(box, 'touchend', { touches: [] })
    vi.advanceTimersByTime(50)
    fire(box, 'scroll')
    vi.advanceTimersByTime(60)
    assert.isTrue(scrollMotion.isMoving(), 'a scroll 60 ms ago extends the glide')
    vi.advanceTimersByTime(41)
    assert.isFalse(scrollMotion.isMoving())
  })

  it('takes a wheel, a thumb drag or a scroll key as the reader’s scroll', () => {
    const cases: Array<(box: EventTarget) => void> = [
      box => {
        fire(box, 'wheel', { deltaY: -40 })
        fire(box, 'scroll')
      },
      box => {
        fire(box, 'keydown', { key: 'PageUp' })
        fire(box, 'scroll')
      },
      box => {
        fire(box, 'pointerdown', { pointerType: 'mouse' })
        fire(box, 'scroll')
      },
    ]
    for (const begin of cases) {
      const box = new EventTarget()
      const stop = scrollMotion.watch(box)
      assert.isFalse(scrollMotion.isMoving())
      begin(box)
      assert.isTrue(scrollMotion.isMoving())
      vi.advanceTimersByTime(restAfter + 1)
      assert.isFalse(scrollMotion.isMoving())
      stop()
    }
  })

  it('rests for every watcher of a box before it tells the first one', () => {
    const box = new EventTarget()
    for (const end of [() => vi.advanceTimersByTime(restAfter + 1), () => fire(box, 'notrecode-reader-sent'), () => scrollMotion.rest()]) {
      const seen: Array<string> = []
      const stops = ['upper', 'lower'].map(name =>
        scrollMotion.watch(box, moved => seen.push(`${name} ${moved ? 'moved' : 'still'}, ${scrollMotion.isMoving() ? 'moving' : 'at rest'}`)),
      )
      fire(box, 'wheel', { deltaY: -40 })
      fire(box, 'scroll')
      end()
      assert.deepStrictEqual(seen, ['upper moved, at rest', 'lower moved, at rest'])
      for (const stop of stops) stop()
    }
  })

  it('starts nothing and does not move for a scroll the page writes itself', () => {
    const box = new EventTarget()
    const rested: Array<boolean> = []
    const stop = scrollMotion.watch(box, moved => rested.push(moved))
    fire(box, 'scroll')
    assert.isFalse(scrollMotion.isMoving(), 'a programmatic jump is not held')
    vi.advanceTimersByTime(restAfter + 1)
    assert.deepStrictEqual(rested, [], 'the page’s own scroll is not the reader’s move')
    stop()
  })

  it('lets go at once when the reader is sent somewhere (a jump), and the scroll after it starts nothing', () => {
    const box = new EventTarget()
    const rested: Array<boolean> = []
    const stop = scrollMotion.watch(box, moved => rested.push(moved))
    fire(box, 'wheel', { deltaY: 40 })
    fire(box, 'scroll')
    assert.isTrue(scrollMotion.isMoving())
    fire(box, 'notrecode-reader-sent')
    assert.isFalse(scrollMotion.isMoving())
    assert.deepStrictEqual(rested, [true], 'the held work lands now')
    fire(box, 'scroll')
    assert.isFalse(scrollMotion.isMoving(), 'the jump’s own scroll event starts nothing')
    stop()
  })

  it('ends sooner on scrollend unless a finger is still down', () => {
    const box = new EventTarget()
    const rested: Array<boolean> = []
    const stop = scrollMotion.watch(box, moved => rested.push(moved))
    fire(box, 'touchstart', { touches: [{}] })
    fire(box, 'touchmove', { touches: [{}] })
    fire(box, 'scrollend')
    assert.isTrue(scrollMotion.isMoving(), 'a finger down is not the end')
    fire(box, 'touchend', { touches: [] })
    fire(box, 'scroll')
    fire(box, 'scrollend')
    assert.isFalse(scrollMotion.isMoving())
    assert.deepStrictEqual(rested, [true])
    stop()
  })

  it('stays in one move while the wheel turns, though Safari sends a scrollend after each step', () => {
    const box = new EventTarget()
    const rested: Array<boolean> = []
    const stop = scrollMotion.watch(box, moved => rested.push(moved))
    for (let step = 0; step < 5; step++) {
      fire(box, 'wheel', { deltaY: -40 })
      fire(box, 'scroll')
      fire(box, 'scrollend')
      assert.isTrue(scrollMotion.isMoving(), `step ${String(step)} is not the end of the move`)
      vi.advanceTimersByTime(16)
    }
    assert.deepStrictEqual(rested, [])
    vi.advanceTimersByTime(restAfter + 1)
    assert.isFalse(scrollMotion.isMoving())
    assert.deepStrictEqual(rested, [true], 'the wheel stopped: one move, one rest')
    stop()
  })
})
