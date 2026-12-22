import * as NodeServices from '@effect/platform-node/NodeServices'
import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { invoke } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { sqlUsageStore } from '@notrecode/usage/store-sql'
import { usagePlugin } from '@notrecode/usage/plugin'
import { usageRecord, usageReport } from '@notrecode/runtime-contracts/usage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { budgetsPlugin } from '../src/index.ts'

/**
 * What the admit guard costs per guarded call once `entries` model calls are on record, both on one SQLite file:
 * the budgets plugin (running totals validated by one primary-key lookup) against the retired observability guard's
 * approach (one `usage.report` per budget per call). Run: `node plugins/budgets/bench/admit.ts`.
 */
const entries = 20_000
const iterations = 2_000

const echo = defineOperation({ id: 'echo.run', kind: 'mutation', input: Schema.Struct({ text: Schema.String }), output: Schema.String })
const echoPlugin = definePlugin({
  id: 'echo',
  version: '1.0.0',
  operations: [echo],
  setup: Effect.succeed([contribute(echo).impl({ name: 'echo', run: input => Effect.succeed(input.text) })]),
})

/** The retired guard: sum the participant's spend through usage.report on every call. */
const reportPerCall = definePlugin({
  id: 'report-per-call',
  version: '1.0.0',
  setup: Effect.succeed([
    contributeEach({
      select: operation => operation.id === echo.id,
      build: () => ({
        phase: 'admit',
        name: 'spend',
        guard: () =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const report = yield* invoke(usageReport, { groupBy: 'participant', participant: invocation.participant.id })

            const spent = report.groups.reduce((total, group) => total + group.costMicros, 0)
            return spent < Number.MAX_SAFE_INTEGER ? Verdict.allow : Verdict.deny('over')
          }).pipe(Effect.orElseSucceed(() => Verdict.deny('unreadable'))),
      }),
    }),
  ]),
})

const measure = (label: string, run: Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    for (let index = 0; index < 200; index++) yield* run
    const start = performance.now()
    for (let index = 0; index < iterations; index++) yield* run

    return { label, microsPerCall: Math.round(((performance.now() - start) * 1e3) / iterations) }
  })

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-budgets-bench-' })
  const services = yield* Layer.build(
    Layer.provideMerge(sqlUsageStore, Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: path.join(root, 'bench.db') }))),
  )
  const budgets = yield* makeKernel([
    usagePlugin,
    echoPlugin,
    budgetsPlugin({
      operations: [echo.id],
      budgets: [{ id: 'all', scope: 'participant', metric: 'costMicros', window: 'day', limit: Number.MAX_SAFE_INTEGER }],
    }),
  ]).pipe(Effect.provideContext(services))
  const record = budgets.invoke(usageRecord, { provider: 'p', model: 'p/m', inputTokens: 10, outputTokens: 5, cachedTokens: 0, costMicros: 7, measured: true })
  for (let index = 0; index < entries; index++) yield* record
  const retired = yield* makeKernel([usagePlugin, echoPlugin, reportPerCall]).pipe(Effect.provideContext(services))
  const unguarded = yield* makeKernel([usagePlugin, echoPlugin]).pipe(Effect.provideContext(services))
  console.table([
    yield* measure('no guard', unguarded.invoke(echo, { text: 'x' })),
    yield* measure('budgets: cached totals + seq check', budgets.invoke(echo, { text: 'x' })),
    yield* measure('retired: usage.report per call', retired.invoke(echo, { text: 'x' })),
  ])
})

await Effect.runPromise(Effect.scoped(program).pipe(Effect.provide(NodeServices.layer)))
