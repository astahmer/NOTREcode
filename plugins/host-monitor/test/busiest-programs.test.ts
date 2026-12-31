import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { BusiestPrograms } from '../src/busiest-programs.ts'
import { hostPrograms, makeHostMonitorPlugin } from '../src/index.ts'

const row = (pid: number, name: string, cpuTimeMs: number) => ({ pid, name, cpuTimeMs })

/** Two processors for 30 seconds: 60 000 ms to use, `busyMs` of them used. */
const reader = Effect.sync(() => {
  const times = { cores: 2, busyMs: 0, totalMs: 0 }
  const programs = BusiestPrograms.make(Effect.sync(() => ({ ...times })))
  const pass = (busyMs: number, rows: ReadonlyArray<ReturnType<typeof row>>) =>
    Effect.gen(function* () {
      times.busyMs += busyMs
      times.totalMs += 60_000
      yield* TestClock.adjust('30 seconds')
      yield* programs.add(rows)
    })

  return { pass, ...programs }
})

describe('busiest programs', () => {
  it.effect('adds up the processes of one program and gives its share of the whole machine', () =>
    Effect.gen(function* () {
      const { latest, pass } = yield* reader
      yield* pass(0, [row(1, 'node', 90_000), row(2, 'node', 5_000), row(3, 'zsh', 10)])
      assert.isNull(yield* latest)
      yield* pass(45_000, [row(1, 'node', 102_000), row(2, 'node', 11_000), row(3, 'zsh', 10), row(4, 'claude', 6_000)])

      assert.deepStrictEqual(yield* latest, {
        from: 30_000,
        to: 60_000,
        programs: [
          { name: 'node', percent: 30 },
          { name: 'claude', percent: 10 },
        ],
        restPercent: 35,
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('counts a process that took over the number of another from its own start', () =>
    Effect.gen(function* () {
      const { latest, pass } = yield* reader
      yield* pass(0, [row(1, 'node', 90_000), row(2, 'git', 500)])
      yield* pass(12_000, [row(1, 'node', 6_000), row(2, 'jj', 6_000)])

      assert.deepStrictEqual((yield* latest)?.programs, [
        { name: 'node', percent: 10 },
        { name: 'jj', percent: 10 },
      ])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('names five at most, and nothing where the system does not say how much there was to use', () =>
    Effect.gen(function* () {
      const { add, latest, pass } = yield* reader
      const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
      yield* pass(0, [])
      yield* pass(
        42_000,
        names.map((name, pid) => row(pid, name, 6_000)),
      )
      const found = yield* latest
      assert.lengthOf(found?.programs ?? [], 5)
      assert.strictEqual(found?.restPercent, 20)

      yield* add([])
      assert.isNull(yield* latest)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('is answered by machine.programs, which has nothing before two readings', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeHostMonitorPlugin()], {})
      assert.isNull(yield* kernel.invoke(hostPrograms, {}))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
