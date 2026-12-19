import { assert, describe, it } from '@effect/vitest'
// The package exports no internal module, and its built types hide this one: the patched source is read by its path.
import * as MountArgs from '../node_modules/@effect/ui/src/internal/mountArgs.ts'
import { Context, Effect, Scheduler, Stream } from 'effect'

/**
 * The View menu stayed shown as `data-closed data-ending-style` (thread-row-purge.system, about one run in three): the
 * menu's `open=false` never reached its mount, so its exit never settled. A mount reads its args from `changes`, whose
 * pull checks what the reader hasn't read and then registers to wait; a fiber that yields between the two missed a
 * publish landing in between and waited for the next one. The patch in `patches/@effect__ui@0.0.0.patch` reads it.
 *
 * Each trial steps a scheduler that yields at every chance by hand and publishes after step `k`, so every point between
 * the reader's check and its wait is hit.
 */
const trial = (publishAfter: number) => {
  const tasks: Array<() => void> = []
  const scheduler: Scheduler.Scheduler = {
    executionMode: 'async',
    shouldYield: () => true,
    makeDispatcher: () => ({ scheduleTask: task => tasks.push(task), flush: () => undefined }),
  }
  const args = MountArgs.make({ open: true })
  const seen: Array<unknown> = []
  Effect.runForkWith(Context.make(Scheduler.Scheduler, scheduler))(
    Stream.runForEach(MountArgs.changes(args), each => Effect.sync(() => seen.push(JSON.stringify(each)))),
  )
  let step = 0
  let published = false
  while (tasks.length > 0 && step < 10_000) {
    tasks.shift()?.()
    step++
    if (!published && step === publishAfter) {
      MountArgs.publish(args, { open: false })
      published = true
    }
  }

  return { published, seen }
}

describe('a mount’s args', () => {
  it('reach a reader whatever point of its pull they are published at', () => {
    const lost: Array<number> = []
    for (let k = 1; k <= 200; k++) {
      const result = trial(k)
      if (!result.published) break
      if (!result.seen.includes('{"open":false}')) lost.push(k)
    }
    assert.deepStrictEqual(lost, [], 'a publish after these steps never reached the reader')
  })
})
