import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, Schedule } from 'effect'
import { Reconnect } from '../src/reconnect.ts'

/** The pauses a client waits when every attempt fails at once, until `total` ms went by. */
const pausesOver = (total: number) =>
  Effect.gen(function* () {
    const step = yield* Schedule.toStep(Reconnect.pauses)
    const pauses: Array<{ readonly at: number; readonly pause: number }> = []
    let now = 0
    while (now < total) {
      const [, duration] = yield* step(now, undefined)
      const pause = Duration.toMillis(duration)
      pauses.push({ at: now, pause })
      now += pause
    }

    return pauses
  })

describe('the pauses between reconnects', () => {
  it.effect('stay near a second while a server may be restarting, and near five once it is away', () =>
    Effect.gen(function* () {
      const pauses = yield* pausesOver(120_000)
      const restarting = pauses.filter(({ at }) => at < 60_000)
      const away = pauses.filter(({ at }) => at >= 60_000)

      assert.isAtMost(pauses[0]?.pause ?? Infinity, 120, 'the first attempt is almost at once')
      assert.isAtMost(Math.max(...restarting.map(({ pause }) => pause)), 1_200)
      assert.isAtLeast(Math.min(...away.map(({ pause }) => pause)), 4_000)
      assert.isAtMost(Math.max(...away.map(({ pause }) => pause)), 6_000)
    }),
  )

  it.effect('differ, so the clients of one server do not all come back in the same instant', () =>
    Effect.gen(function* () {
      const pauses = yield* pausesOver(60_000)
      assert.isAbove(new Set(pauses.slice(5).map(({ pause }) => pause)).size, 1)
    }),
  )
})
