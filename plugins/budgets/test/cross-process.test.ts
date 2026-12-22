import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { usageRecord } from '@notrecode/runtime-contracts/usage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { type Budget, budgetsPlugin, budgetsResume, budgetsSet, budgetsStatus } from '../src/index.ts'
import { alice } from './harness.ts'

const echo = defineOperation({
  id: 'echo.run',
  kind: 'mutation',
  description: 'Echoes its text. Runs only when the user asked.',
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.String,
})

const echoPlugin = definePlugin({
  id: 'echo',
  version: '1.0.0',
  operations: [echo],
  setup: Effect.succeed([contribute(echo).impl({ name: 'echo', run: input => Effect.succeed(input.text) })]),
})

/** One call's spend: a token count, at no price, so the budget below counts calls. */
const oneCall = { provider: 'scripted', model: 'scripted/default', inputTokens: 40, outputTokens: 10, cachedTokens: 0, costMicros: 7, measured: true }

/**
 * A kernel on the SQLite file `filename`: its own connection, store, cached totals and definitions, sharing nothing with
 * the other kernel but the file — which is what a second process shares.
 */
const kernelOn = (filename: string, budgets: ReadonlyArray<Budget>, options: { readonly cacheMillis?: number } = {}) =>
  Effect.gen(function* () {
    const services = yield* Layer.build(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename }), memoryUsageStore))
    return yield* makeKernel([usagePlugin, echoPlugin, budgetsPlugin({ operations: ['echo.run'], budgets, ...options })]).pipe(Effect.provideContext(services))
  }).pipe(Effect.provide(NodeServices.layer))

describe('budgets across two kernels on one SQLite file', () => {
  it.live(
    're-reads a cached total when a second kernel on the same file records spend (two kernels in one process stand in for two processes; the check tested is the SQLite MAX(seq) one)',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-budgets-cross-' })
        const filename = path.join(root, 'budgets.db')
        const budgets: ReadonlyArray<Budget> = [{ id: 'daily', scope: 'installation', metric: 'calls', window: 'day', limit: 1 }]

        // A reads the total, caches it with the newest sequence number in the ledger (0: nothing spent yet).
        const first = yield* kernelOn(filename, budgets)
        assert.deepStrictEqual(
          (yield* first.invoke(budgetsStatus, {})).map(status => [status.spent, status.percent]),
          [[0, 0]],
        )

        // B, a separate kernel on the same file, records the spend row A never counted.
        const second = yield* kernelOn(filename, budgets)
        yield* second.invoke(usageRecord, oneCall)
        assert.deepStrictEqual(
          (yield* second.invoke(budgetsStatus, {})).map(status => status.spent),
          [1],
          'the ledger holds one call, written by the second kernel',
        )

        // A's next admit reads MAX(seq) again, sees a row it never counted and refuses, rather than trusting its cached 0.
        const outcome = yield* Effect.result(first.invoke(echo, { text: 'spend anyway' }))
        assert.strictEqual(outcome._tag, 'Failure', "the second kernel's spend reached the guard that cached the total")
        assert.strictEqual(outcome._tag === 'Failure' ? outcome.failure._tag : 'Allowed', 'OperationDenied')
        assert.include(
          outcome._tag === 'Failure' && 'reason' in outcome.failure ? String(outcome.failure.reason) : '',
          'budget daily (installation): 1 calls of 1 calls spent in this day',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two kernels boot and migrate the same SQLite file: above the 10 s budget only on a loaded machine.
    20_000,
  )

  // R13-J: `notre budgets set --no-resume` beside a running server, then Resume in the page within the definitions cache
  // window, retried the run against the limit the server had cached and refused it again.
  it.live(
    'a resume re-reads the budgets, so a limit another process raised lets the held call through',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-budgets-cross-' })
        const filename = path.join(root, 'budgets.db')
        const capped: Budget = { id: 'daily', scope: 'installation', metric: 'calls', window: 'day', limit: 1 }
        // A cache window no test outlives: only an explicit re-read can show the raised limit.
        const server = yield* kernelOn(filename, [], { cacheMillis: 3_600_000 })
        yield* server.invoke(budgetsSet, { budget: capped, resume: false }).pipe(withInvocation(alice))
        yield* server.invoke(usageRecord, oneCall)
        assert.strictEqual((yield* Effect.flip(server.invoke(echo, { text: 'over' })))._tag, 'OperationDenied', 'the server cached the limit of 1')

        const cli = yield* kernelOn(filename, [], { cacheMillis: 3_600_000 })
        yield* cli.invoke(budgetsSet, { budget: { ...capped, limit: 10 }, resume: false }).pipe(withInvocation(alice))

        yield* server.invoke(budgetsResume, { id: 'daily' }).pipe(withInvocation(alice))
        assert.strictEqual(yield* server.invoke(echo, { text: 'under the raised limit' }), 'under the raised limit')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two kernels boot and migrate the same SQLite file: above the 10 s budget only on a loaded machine.
    20_000,
  )

  // R13-L (the NOTREcode lead's decision): a Retry on a refused run is just the next guarded call, and the definitions
  // cache must not refuse it against a limit another process already raised, nor wait out the cache window.
  it.live(
    'a budget written by another process reaches the next guarded call, without a resume and inside the cache window',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-budgets-cross-' })
        const filename = path.join(root, 'budgets.db')
        const capped: Budget = { id: 'daily', scope: 'installation', metric: 'calls', window: 'day', limit: 1 }
        const server = yield* kernelOn(filename, [], { cacheMillis: 3_600_000 })
        yield* server.invoke(budgetsSet, { budget: capped, resume: false }).pipe(withInvocation(alice))
        yield* server.invoke(usageRecord, oneCall)
        assert.strictEqual((yield* Effect.flip(server.invoke(echo, { text: 'over' })))._tag, 'OperationDenied', 'the server cached the limit of 1')

        // Raised beside the server: the server's next call, the retry, decides against the new limit.
        const cli = yield* kernelOn(filename, [], { cacheMillis: 3_600_000 })
        yield* cli.invoke(budgetsSet, { budget: { ...capped, limit: 10 }, resume: false }).pipe(withInvocation(alice))
        assert.strictEqual(yield* server.invoke(echo, { text: 'the retry' }), 'the retry', 'the raised limit lets the retried call through')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two kernels boot and migrate the same SQLite file: above the 10 s budget only on a loaded machine.
    20_000,
  )
})
