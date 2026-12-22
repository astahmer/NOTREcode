import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Option } from 'effect'
import { born, greet } from './fixtures.ts'
import { expectTag, platform, untilOutcome, workspace } from './workspace.ts'

/**
 * The failure a wait that ran out gives: the stage it reached, and the one it did not. An armed watcher and one whose
 * `reconcileArmed` is still running look the same from outside the host — the platform's ready signal is not part of
 * its API — so the missing stage names both of its candidates instead of guessing one.
 */
const notReached = (stages: ReadonlyArray<string>) =>
  Effect.die(
    new Error(
      `the arm-time load reported no outcome within 8 seconds; reached: ${stages.join(', ')}. Not reached: the arm-time read, so either the OS watcher never reported ready or reconcileArmed did not finish, and the file already on disk never loaded`,
    ),
  )

/**
 * A plugin file that is on disk when the OS watcher arms, or that lands while it arms, fires no event: `fs.watch` gives
 * no ready signal and the installation is asynchronous. The host therefore reads the source once when the watcher
 * reports ready (`onReady`), so one save is always enough and a dropped-in file needs no second write.
 */
describe('the plugin watcher arming', () => {
  it.live('a file already in the source when watching starts is loaded, without a second save', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      // Written before `watch` runs at all: no event can ever fire for it, so only the arm-time read can load it.
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi' })
      const { kernel, host } = yield* ws.boot()
      const outcomes = yield* host.subscribe
      // The stages this test walked, so a wait that runs out names the one it did not reach: a bare timeout said only
      // that something took 10 s (main's checks of e11fc310 and e71d31e6 left this red twice with nothing else to read).
      const stages: Array<string> = []
      const reached = (stage: string) => Effect.sync(() => stages.push(stage))
      yield* reached('the host booted')
      const watcher = yield* Effect.forkChild(host.watch)
      yield* reached('watch forked')
      const reload = yield* untilOutcome(Effect.void, outcomes).pipe(Effect.timeoutOption('8 seconds'))
      if (Option.isNone(reload)) return yield* notReached(stages)
      yield* reached('the arm-time read published an outcome')
      yield* expectTag(reload.value, 'Reloaded')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'hi ada', 'the file on disk serves')

      // The watch still reports what lands after it armed: the reconcile is one read, not a replacement for events.
      yield* ws.write('installation', 'born.plugin.ts', { id: 'born', born: true })
      const added = yield* expectTag(yield* untilOutcome(Effect.void, outcomes), 'Reloaded')
      assert.deepStrictEqual(added.changes.added, ['born'])
      assert.isNumber(yield* kernel.invoke(born, {}))

      yield* Fiber.interrupt(watcher)
    }).pipe(Effect.provide(platform)),
  )
})
