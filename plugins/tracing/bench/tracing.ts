import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { Effect } from 'effect'
import { makeRunningWork } from '../src/running-work.ts'
import { exportingTracer } from '../src/tracer-exporter.ts'
import { spanContribution, tracingPlugin } from '../src/tracing.ts'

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

/** A call of about 40 steps, like a handler that maps rows: what the stop recorder adds is paid per step. */
const stepsFixture = definePlugin({
  id: 'steps-fixture',
  version: '1.0.0',
  operations: [usageReport],
  setup: Effect.succeed([
    contribute(usageReport).impl({
      name: 'fixture',
      run: () =>
        Effect.gen(function* () {
          for (let step = 0; step < 40; step++) yield* Effect.sync(() => step)

          return { groups: [] }
        }),
    }),
  ]),
})

const middle = (values: ReadonlyArray<number>) => values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0

/** Nanoseconds per call over 200 calls. */
const turnOf = (run: Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    const start = performance.now()
    for (let call = 0; call < 200; call++) yield* run

    return Math.round(((performance.now() - start) * 1e6) / 200)
  })

const exported = { export: () => undefined }
const spansOnly = definePlugin({ id: 'spans', version: '1.0.0', setup: Effect.succeed([spanContribution(exportingTracer(exported))]) })
const spansAndStops = definePlugin({
  id: 'spans-stops',
  version: '1.0.0',
  setup: Effect.sync(() => [spanContribution(exportingTracer(exported, makeRunningWork(() => performance.now()).context), [], true)]),
})

const program = Effect.gen(function* () {
  const plain = yield* makeKernel([usageFixture])
  const traced = yield* makeKernel([tracingPlugin, usageFixture])
  console.table([
    yield* measure('usage.report without tracing plugin', plain.invoke(usageReport, { groupBy: 'participant' })),
    yield* measure('usage.report with tracing plugin (default tracer)', traced.invoke(usageReport, { groupBy: 'participant' })),
  ])

  const spans = (yield* makeKernel([spansOnly, stepsFixture])).invoke(usageReport, { groupBy: 'participant' })
  const stops = (yield* makeKernel([spansAndStops, stepsFixture])).invoke(usageReport, { groupBy: 'participant' })
  // Many short turns and their middle value: another program on the machine then spoils some turns, not the answer.
  const turns: Array<{ readonly spans: number; readonly stops: number }> = []
  for (let turn = 0; turn < 300; turn++) turns.push({ spans: yield* turnOf(spans), stops: yield* turnOf(stops) })
  const steady = turns.slice(20)
  console.table({
    'spans, ns per call of 40 steps': middle(steady.map(turn => turn.spans)),
    'spans and stops, ns per call of 40 steps': middle(steady.map(turn => turn.stops)),
    'added by stops, ns per call of 40 steps': middle(steady.map(turn => turn.stops - turn.spans)),
  })
})
await Effect.runPromise(Effect.scoped(program))
