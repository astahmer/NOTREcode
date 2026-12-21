import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsRecover } from '@notrecode/runs/contracts'
import { Effect, Exit, Option, Queue, Ref } from 'effect'
import { serveHandoff } from '../src/serve-handoff.ts'

/**
 * A recovery pass starts the turns that read input left unread (agent-runtimes' `resumeUnread` observes each pass). In a
 * handed-off server every one of those starts hit the drain gate: 231 "input a turn never read was not resumed" warnings
 * in the 05:53 drain (2026-12-21). A draining server runs no recovery pass; its successor runs them.
 */

/** `passes` counts the passes that ran; `observed` gets one item per pass an observer saw start (observers run detached). */
const recovery = (passes: { count: number }, observed: Queue.Queue<void>) =>
  definePlugin({
    id: 'fixture-recovery',
    version: '1.0.0',
    operations: [runsRecover],
    setup: Effect.succeed([
      contribute(runsRecover).impl({
        name: 'fixture',
        run: () =>
          Effect.sync(() => {
            passes.count += 1
            return { resumed: [], drifted: [], failed: [], leased: [], parked: [] }
          }),
      }),
      contribute(runsRecover).observe({
        name: 'fixture-unread-input',
        tap: event => (event._tag === 'Started' ? Queue.offer(observed, undefined).pipe(Effect.asVoid) : Effect.void),
      }),
    ]),
  })

describe('serve drain gate: recovery passes', () => {
  it.live('a draining server runs no recovery pass, and nothing observing one starts', () =>
    Effect.gen(function* () {
      const passes = { count: 0 }
      const observed = yield* Queue.unbounded<void>()
      const kernel = yield* makeKernel([recovery(passes, observed), serveHandoff.drainGate(yield* Ref.make(true))])
      const exit = yield* Effect.exit(kernel.invoke(runsRecover, {}))
      assert.isTrue(Exit.isFailure(exit), 'the draining server ran a recovery pass')
      assert.strictEqual(passes.count, 0)
      assert.isTrue(Option.isNone(yield* Queue.take(observed).pipe(Effect.timeoutOption('200 millis'))), 'an observer saw the pass start')
    }),
  )

  it.live('a serving server recovers as before', () =>
    Effect.gen(function* () {
      const passes = { count: 0 }
      const observed = yield* Queue.unbounded<void>()
      const kernel = yield* makeKernel([recovery(passes, observed), serveHandoff.drainGate(yield* Ref.make(false))])
      yield* kernel.invoke(runsRecover, {})
      assert.strictEqual(passes.count, 1)
      assert.isTrue(Option.isSome(yield* Queue.take(observed).pipe(Effect.timeoutOption('5 seconds'))), 'no observer saw the pass start')
    }),
  )
})
