import { assert, describe, it } from '@effect/vitest'
import { Cause, Duration, Effect, Fiber, Logger, Ref } from 'effect'
import { TestClock } from 'effect/testing'
import { keepFollowing } from '../src/follow-loop.ts'

/**
 * A serve that hands over keeps its old process alive only while it still drives work, so every loop it forked has to end
 * when the scope that owns its services closes. `Effect.catchCause` catches an interruption too: on 2026-12-20 a follow
 * whose server was draining swallowed its own stop mid-read and restarted every 5 s against a database that process had
 * already closed, which fails without a SQLite result code — 3 614 `Failed to prepare statement` warnings, each one
 * claiming it would restart, where the one line that still named its cause said `database is not open`. These tests pin
 * both halves of the rule: an interrupted follow ends, and a follow that cannot restart says so at error level instead of
 * dropping the reports it exists for.
 */

const every: Duration.Input = '5 seconds'

const stopped = 'delegation: following subagent runs stopped'
const resumed = 'delegation: following subagent runs resumed'
const silent = "a subagent's late failure is not reported"

/** A cause the SQL layer produces once its connection is gone: no result code, so only the message names it. */
const closedDatabase = () => new Error('database is not open')

const options = { stopped, resumed, silent, every, handle: { retired: Effect.never } }

interface Logged {
  readonly level: string
  readonly text: string
}

/** Runs `effect` with a logger that keeps each line's level and text in `into` instead of printing it. */
const collecting = <A, E, R>(effect: Effect.Effect<A, E, R>, into: Array<Logged>) => {
  const collector = Logger.make<unknown, void>(options => {
    const message = Array.isArray(options.message) ? options.message : [options.message]
    into.push({ level: options.logLevel, text: message.map(part => String(part)).join(' ') })
  })
  return effect.pipe(Effect.provide(Logger.layer([collector], { mergeWithExisting: false })))
}

/** A follow that fails every time it runs, counting the attempts, as the cursor read does against a closed database. */
const failing = (attempts: Ref.Ref<number>) => Ref.updateAndGet(attempts, count => count + 1).pipe(Effect.andThen(Effect.fail(closedDatabase())))

describe('a follow loop that cannot run', () => {
  it.effect('ends when its server stops it, instead of restarting against the connection that server closed', () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      const logged: Array<Logged> = []
      // What a reader sees when a serve drains with a follow still mid-read: the read fails as the stop lands, so one
      // cause carries both. A loop that catches that repeats into the database its server closed, one restart per
      // spacing for as long as the old process is up.
      const stoppedMidRead = Ref.updateAndGet(attempts, count => count + 1).pipe(
        Effect.andThen(Effect.failCause(Cause.combine(Cause.fail(closedDatabase()), Cause.interrupt()))),
      )
      yield* Effect.forkChild(collecting(keepFollowing(options)(stoppedMidRead), logged))

      yield* TestClock.adjust('1 minute')
      // One attempt, not twelve: the stop ended the loop and its fiber instead of repeating after each spacing.
      assert.strictEqual(yield* Ref.get(attempts), 1)

      // What the interruption says is not a report: no error line claims a follow is missing after a clean stop.
      assert.deepStrictEqual(
        logged.filter(line => line.level === 'Error'),
        [],
      )
    }),
  )

  it.effect('reports the first misses one by one and then only when the count doubles, the loud ones at error level', () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      const logged: Array<Logged> = []
      const fiber = yield* Effect.forkChild(collecting(keepFollowing(options)(failing(attempts)), logged))

      // One attempt now, then one per spacing: attempt 1 at once, 2 at 5 s, … 16 at 75 s.
      for (let step = 0; step < 15; step++) yield* TestClock.adjust(every)
      const tried = yield* Ref.get(attempts)
      yield* Fiber.interrupt(fiber)

      assert.strictEqual(tried, 16)
      // Attempts 1–3 warn, 4, 8 and 16 read as errors, and nothing between them: 16 attempts, 6 lines, not 16.
      assert.deepStrictEqual(
        logged.map(line => line.level),
        ['Warn', 'Warn', 'Warn', 'Error', 'Error', 'Error'],
      )
      assert.include(logged[0]?.text, 'attempt 1')
      assert.include(logged[0]?.text, 'database is not open')
      assert.include(logged[3]?.text, 'attempt 4')
      assert.include(logged[3]?.text, silent)
      assert.include(logged[5]?.text, 'attempt 16')
    }),
  )

  it.effect('says following is back once a run succeeds, and counts the attempts it missed', () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0)
      const logged: Array<Logged> = []
      // Two misses, then reads that answer: the loop must say it recovered rather than go quiet.
      const loop = Ref.updateAndGet(attempts, count => count + 1).pipe(
        Effect.andThen(Ref.get(attempts)),
        Effect.flatMap(tried => (tried <= 2 ? Effect.fail(closedDatabase()) : Effect.void)),
      )
      const fiber = yield* Effect.forkChild(collecting(keepFollowing(options)(loop), logged))

      yield* TestClock.adjust('20 seconds')
      yield* Fiber.interrupt(fiber)

      const recovered = logged.filter(line => line.text.startsWith(resumed))
      assert.strictEqual(recovered.length, 1)
      assert.include(recovered[0]?.text, 'after 2 failed attempts')
      assert.strictEqual(recovered[0]?.level, 'Warn')
    }),
  )
})
