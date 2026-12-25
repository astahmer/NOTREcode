import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsList, runsPlugin } from '@notrecode/runs'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { delegationPlugin } from '../src/plugin.ts'

/**
 * Every `notre` command that boots the plugins swept the whole installation's children at its start: 62 commands in 5.8
 * minutes read for 13.4 s, beside a server that makes the same sweep every minute (2026-12-25).
 */

/** Lets the sweeps that are due run to their end: they read a database in memory, so they never leave the scheduler. */
const settle = Effect.repeat(Effect.yieldNow, { times: 500 })

/** A process of `lifetime` on a database that already holds one open child; `asked` counts each sweep's reads by its name. */
const process = (lifetime: typeof HostLifetime.Service) =>
  Effect.gen(function* () {
    const asked = new Map<string, number>()
    const counter = definePlugin({
      id: 'fixture-count',
      version: '1.0.0',
      setup: Effect.succeed([
        contribute(runsList).around({
          name: 'count',
          band: 'outermost',
          wrap: next => input =>
            Effect.gen(function* () {
              const { participant } = yield* CurrentInvocation
              asked.set(participant.id, (asked.get(participant.id) ?? 0) + 1)

              return yield* next(input)
            }),
        }),
      ]),
    })
    yield* makeKernelWithBus([threadsPlugin, runsPlugin(), counter, delegationPlugin()]).pipe(Effect.provideService(HostLifetime, lifetime))
    yield* settle
    const sql = yield* SqlClient.SqlClient
    const row = { child_thread: 'child', parent_thread: 'coordinator', run_id: 'run', agent: 'worker', title: 'child', task: 'a task' }
    yield* sql`INSERT INTO delegations ${sql.insert({ ...row, depth: 1, created_at: 0 })}`
    const minutes = (count: number) =>
      Effect.gen(function* () {
        asked.clear()
        for (let minute = 0; minute < count; minute++) {
          yield* TestClock.adjust('1 minute')
          yield* settle
        }

        return { stalled: asked.get('automation:delegation-stalled') ?? 0, limit: asked.get('automation:delegation-limit-resume') ?? 0 }
      })

    return { minutes }
  })

const provided = <A, E>(use: Effect.Effect<A, E, Effect.Services<ReturnType<typeof process>>>) =>
  use.pipe(Effect.scoped, Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)))

describe('which process looks after the subagents every minute', () => {
  it.effect('a server does, once a minute', () =>
    provided(
      Effect.gen(function* () {
        const { minutes } = yield* process({ takesRuns: true, recoverRuns: true })
        assert.deepStrictEqual(yield* minutes(3), { stalled: 3, limit: 3 })
      }),
    ),
  )

  it.effect('a one-shot command never does, with or without a server', () =>
    provided(
      Effect.gen(function* () {
        const { minutes } = yield* process({ submitOnly: true, recoverRuns: false, takesRuns: false, besideServer: Effect.succeed(false) })
        assert.deepStrictEqual(yield* minutes(3), { stalled: 0, limit: 0 })
      }),
    ),
  )

  it.effect('a terminal leaves it to the server beside it, and takes over once that server is gone', () =>
    provided(
      Effect.gen(function* () {
        let served = true
        const { minutes } = yield* process({ recoverRuns: false, besideServer: Effect.sync(() => served) })
        assert.deepStrictEqual(yield* minutes(3), { stalled: 0, limit: 0 })
        served = false
        assert.deepStrictEqual(yield* minutes(2), { stalled: 2, limit: 2 })
      }),
    ),
  )
})
