import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { local } from '@notrecode/runtime'
import { usageCorrectCopies } from '@notrecode/runtime-contracts/usage'
import { usageCorrect } from '@notrecode/usage/contracts'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { backlogPlugin } from '../src/plugin.ts'

/** Handed to the runtime below with settings of its own. */
const ownPlugins = new Set(['backlog'])

const at = Date.UTC(2026, 11, 24, 12)

describe('the receipts of a corrected call', () => {
  it.live('are counted by the list, corrected through the plugin, and too many of them stop the correction', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-backlog-receipts-' })
      const opened = yield* Deferred.make<SqlClient.SqlClient>()
      const database = definePlugin({
        id: 'backlog-test-database',
        version: '0.0.0',
        setup: Effect.flatMap(SqlClient.SqlClient, sql => Effect.as(Deferred.succeed(opened, sql), [])),
      })
      const runtime = local({
        project: null,
        pluginLoad: 'off',
        builtins: distribution => distribution.filter(entry => !ownPlugins.has(entry.id)),
        plugins: [backlogPlugin({}), database],
      })
      const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
      yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const sql = yield* Deferred.await(opened)
        /** Adds receipts until there are `count`, each for 100 tokens in. */
        const receipts = (count: number) =>
          sql`WITH RECURSIVE n(i) AS (SELECT (SELECT COUNT(*) FROM backlog_receipts) + 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
            INSERT INTO backlog_receipts (run_id, item, thread_id, calls, input_tokens, output_tokens, cost_micros, at)
            SELECT 'r' || i, 'aaaa', 't' || i, 1, 100, 10, 10, ${at} FROM n`
        const list = kernel.invoke(usageCorrect, { days: '2026-12-24' })

        yield* receipts(10_000)
        assert.strictEqual((yield* list).copyRows, 10_000)

        const from = { inputTokens: 90, outputTokens: 5, costMicros: 5 }
        const none = { inputTokens: 0, outputTokens: 0, costMicros: 0 }
        const elsewhere = { id: 1, at, run: null, thread: 'elsewhere', participant: 'agent:claude-code', model: 'opus', from, to: none }
        assert.deepStrictEqual(yield* kernel.invoke(usageCorrectCopies, elsewhere), elsewhere)
        const refused = yield* Effect.flip(kernel.invoke(usageCorrectCopies, { ...elsewhere, thread: 't1', from: { ...from, inputTokens: 101 } }))
        assert.include(JSON.stringify(refused), 'does not hold the call')

        yield* receipts(10_001)
        const stopped = yield* Effect.flip(list)
        assert.include(JSON.stringify(stopped), '10001 backlog receipts')
        assert.include(JSON.stringify(stopped), 'needs an index on the thread first')
      }).pipe(withInvocation(human('local')), Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
