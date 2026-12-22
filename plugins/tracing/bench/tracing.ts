import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { Effect } from 'effect'
import { tracingPlugin } from '../src/tracing.ts'

const iterations = 100_000
const measure = (label: string, run: Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    for (let index = 0; index < 5_000; index++) yield* run
    const start = performance.now()
    for (let index = 0; index < iterations; index++) yield* run

    return { label, nsPerCall: Math.round(((performance.now() - start) * 1e6) / iterations) }
  })

/** A call to `usage.report` with nothing to group: the bench measures the tracing plugin's per-call span cost. */
const usageFixture = definePlugin({
  id: 'usage-fixture',
  version: '1.0.0',
  operations: [usageReport],
  setup: Effect.succeed([contribute(usageReport).impl({ name: 'fixture', run: () => Effect.succeed({ groups: [] }) })]),
})

const program = Effect.gen(function* () {
  const plain = yield* makeKernel([usageFixture])
  const traced = yield* makeKernel([tracingPlugin, usageFixture])
  console.table([
    yield* measure('usage.report without tracing plugin', plain.invoke(usageReport, { groupBy: 'participant' })),
    yield* measure('usage.report with tracing plugin (default tracer)', traced.invoke(usageReport, { groupBy: 'participant' })),
  ])
})
await Effect.runPromise(Effect.scoped(program))
