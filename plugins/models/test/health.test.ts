import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { healthList } from '@notrecode/health/contracts'
import { healthPlugin } from '@notrecode/health'
import { UsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { UsageStoreError } from '@notrecode/runtime-contracts/usage'
import { Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { modelsConfig } from '../src/config.ts'
import { modelsPlugin } from '../src/models-plugin.ts'
import { scriptedModels } from '../src/scripted.ts'
import { envSecrets } from '../src/secrets.ts'
import { ask, collect, textOf } from './harness.ts'

/** A usage meter whose database is locked: every append fails. */
const lockedStore = Layer.succeed(UsageStore, {
  append: () => Effect.fail(new UsageStoreError({ reason: 'database is locked' })),
  report: () => Effect.succeed({ groups: [] }),
  calls: () => Effect.succeed([]),
  timing: () => Effect.succeed({ ttftCalls: 0, ttftMs: 0, outputMs: 0, outputTokens: 0 }),
  lastTurn: () => Effect.succeed({ outputMs: 0, outputTokens: 0 }),
  turns: () => Effect.succeed({ readTo: { updatedAt: 0, runId: '' }, ended: { toolMs: 0, activeMs: 0, waitingMs: 0 }, open: [] }),
  keepTurns: () => Effect.void,
  requests: () => Effect.succeed({ requests: [], total: 0, outcomes: { succeeded: 0, failed: 0, aborted: 0 } }),
  dashboard: () => Effect.fail(new UsageStoreError({ reason: 'database is locked' })),
  importEntries: () => Effect.succeed({ imported: 0, skipped: 0 }),
  cacheDays: () => Effect.succeed([]),
})

describe('a failed usage.record (gap P-3)', () => {
  it.effect('keeps the answer and lands in health.list instead of only the log', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([
        usagePlugin,
        healthPlugin(),
        modelsPlugin(),
        scriptedModels({ turns: [{ text: ['Hi'], usage: { inputTokens: 3, outputTokens: 1 } }] }),
      ])
      const parts = yield* collect(kernel, ask('scripted/default', 'hi'))
      assert.strictEqual(textOf(parts), 'Hi')
      const { entries } = yield* kernel.invoke(healthList, {})
      assert.deepStrictEqual(
        entries.map(entry => [entry.source, entry.count, entry.state]),
        [['usage.record', 1, 'failing']],
      )
      assert.include(entries[0]?.lastError ?? '', 'database is locked')
    }).pipe(Effect.provide(Layer.mergeAll(lockedStore, modelsConfig({}), envSecrets, FetchHttpClient.layer, SqliteClient.layer({ filename: ':memory:' })))),
  )
})
