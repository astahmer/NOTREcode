import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, Layer } from 'effect'
import { type UsageRecordInput, usageRecord, usageReport } from '@notrecode/runtime-contracts/usage'
import { memoryUsageStore, type UsageStore } from '../src/usage-store.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { usagePlugin } from '../src/usage-plugin.ts'
import { usageRequests } from '../src/usage-contracts.ts'

/**
 * A call made inside a run is recorded with that run (plan 32 S5): an agent turn invokes under its run id as the
 * correlation, so a plan reads each round's tokens by the round's turn run instead of guessing from a time window.
 */

const sqlStore = sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))

const call: UsageRecordInput = {
  provider: 'scripted',
  model: 'm/a',
  thread: 't1',
  inputTokens: 10,
  outputTokens: 4,
  cachedTokens: 0,
  costMicros: 3,
  measured: true,
}

const asRun = (correlationId: string) => withInvocation({ participant: { id: 'agent', kind: 'agent' }, scope: {}, correlationId })

const recordAndReport = (store: Layer.Layer<UsageStore, unknown>) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([usagePlugin])
    yield* kernel.invoke(usageRecord, call).pipe(asRun('round-1-turn'))
    yield* kernel.invoke(usageRecord, call).pipe(asRun('round-1-turn'))
    yield* kernel.invoke(usageRecord, call).pipe(asRun('round-2-turn'))
    const report = yield* kernel.invoke(usageReport, { groupBy: 'run', thread: 't1' })
    const everyThread = yield* kernel.invoke(usageReport, { groupBy: 'run' })
    const requests = yield* kernel.invoke(usageRequests, { thread: 't1' })

    const totals = (groups: typeof report.groups) =>
      groups.map(group => ({ key: group.key, calls: group.calls, tokens: group.inputTokens + group.outputTokens }))

    return {
      groups: totals(report.groups),
      everyThread: totals(everyThread.groups),
      runs: requests.requests.map(entry => entry.run ?? null),
    }
  }).pipe(Effect.provide(store))

describe('usage by run', () => {
  it.effect('records the run a call was made in, and totals a thread per run on both stores', () =>
    Effect.gen(function* () {
      const expected = [
        { key: 'round-1-turn', calls: 2, tokens: 28 },
        { key: 'round-2-turn', calls: 1, tokens: 14 },
      ]
      for (const store of [memoryUsageStore, sqlStore]) {
        const read = yield* recordAndReport(store)
        assert.sameDeepMembers([...read.groups], expected)
        // Failed until 2026-12-24: it also asked the hourly totals, which keep no run.
        assert.sameDeepMembers([...read.everyThread], expected)
        assert.sameMembers([...read.runs], ['round-1-turn', 'round-1-turn', 'round-2-turn'])
      }
    }),
  )
})
