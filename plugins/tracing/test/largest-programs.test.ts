import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
import { LargestPrograms } from '../src/largest-programs.ts'

const hostPrograms = defineOperation({ id: 'machine.programs', kind: 'query', input: Schema.Struct({}), output: Schema.Json })

const host = (answer: Schema.Json) =>
  definePlugin({
    id: 'host-stand-in',
    version: '1.0.0',
    operations: [hostPrograms],
    setup: Effect.succeed([contribute(hostPrograms).impl({ name: 'kept', run: () => Effect.succeed(answer) })]),
  })

describe('largest programs', () => {
  it.effect('reads what the Host plugin keeps', () =>
    Effect.gen(function* () {
      const kept = { from: 1_000, to: 31_000, programs: [{ name: 'node', percent: 41.5 }], restPercent: 12 }
      const kernel = yield* makeKernel([host(kept)])
      assert.deepStrictEqual(yield* LargestPrograms.read({ current: Effect.succeed(kernel) }), kept)
    }).pipe(Effect.scoped),
  )

  it.effect('has nothing without that plugin, or before it has read the machine twice', () =>
    Effect.gen(function* () {
      const without = yield* makeKernel([])
      const early = yield* makeKernel([host(null)])
      assert.isNull(yield* LargestPrograms.read({ current: Effect.succeed(without) }))
      assert.isNull(yield* LargestPrograms.read({ current: Effect.succeed(early) }))
    }).pipe(Effect.scoped),
  )
})
