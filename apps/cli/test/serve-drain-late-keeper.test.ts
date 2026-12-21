import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Duration, Effect, Schema } from 'effect'
import { serveHandoff } from '../src/serve-handoff.ts'

/**
 * A keeper turn can start after the draining server's first handover (2026-12-20 22:29: four Vibe turns on :7340 were
 * not handed over and died with the drain cap). The drain hands such a turn over too: it neither holds the drain nor is
 * stopped when the server's scope closes.
 */

const RunIds = Schema.Struct({ runIds: Schema.Array(Schema.String) })

const drivingContract = defineOperation({
  id: 'runs.driving',
  kind: 'query',
  description: 'fixture',
  input: Schema.Struct({}),
  output: RunIds,
})

const handoverContract = defineOperation({
  id: 'agent.external.handover',
  kind: 'mutation',
  description: 'fixture',
  input: Schema.Struct({ warmOnly: Schema.optionalKey(Schema.Boolean) }),
  output: RunIds,
})

/** A server driving `driving`, whose keepers follow `kept(polls)` at each handover, `polls` counting its drain reads so far. */
const fixture = (options: { readonly driving: ReadonlyArray<string>; readonly kept: (polls: number) => ReadonlyArray<string> }) => {
  let polls = 0
  return definePlugin({
    id: 'fixture-late-keeper',
    version: '1.0.0',
    operations: [drivingContract, handoverContract],
    setup: Effect.succeed([
      contribute(drivingContract).impl({
        name: 'fixture',
        run: () =>
          Effect.sync(() => {
            polls += 1
            return { runIds: [...options.driving] }
          }),
      }),
      contribute(handoverContract).impl({ name: 'fixture', run: () => Effect.sync(() => ({ runIds: [...options.kept(polls)] })) }),
    ]),
  })
}

describe('serve handoff: the drain hands over keeper turns that start during it', () => {
  it.live('a keeper turn that starts after the first handover is handed over and does not hold the drain', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([fixture({ driving: ['late-vibe'], kept: () => ['late-vibe'] })])
      const drained = yield* serveHandoff.drain({ kernel, handed: new Set(), cap: Duration.seconds(5) })
      assert.isFalse(drained.capped, 'the drain waited for a turn its keeper keeps')
      assert.isTrue(drained.handed.has('late-vibe'), 'the late keeper turn was not handed over')
    }),
  )

  it.live('at the cap, a keeper turn that started after the last read is handed over before the scope closes', () =>
    Effect.gen(function* () {
      // The cap passes before the second read (reads are 250 ms apart): only a handover at the cap can see this turn.
      const kernel = yield* makeKernel([fixture({ driving: ['stuck-step'], kept: polls => (polls === 0 ? [] : ['late-vibe']) })])
      const drained = yield* serveHandoff.drain({ kernel, handed: new Set(), cap: Duration.millis(200) })
      assert.isTrue(drained.capped)
      assert.isTrue(drained.handed.has('late-vibe'), 'a keeper turn alive at the cap was left to be stopped')
    }),
  )
})
