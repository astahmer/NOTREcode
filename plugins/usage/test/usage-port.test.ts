import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { invoke } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type UsageEntry, usageRecord } from '@notrecode/runtime-contracts/usage'
import { Effect, FileSystem, Option, Path, Ref, Schema } from 'effect'
import { usageOperations } from '../src/usage-contracts.ts'

/**
 * The usage contract's home (plans/31-deferred.md D). `usage.record` is how every producer reports what a model
 * call consumed, and a hosted profile has no observability plugin: a profile that supplies a recorder contribution must
 * be able to record usage, which means the contract cannot live in the plugin whose default recorder it also is.
 *
 * Three claims: the contract is importable from `@notrecode/runtime-contracts` as the very object observability
 * lists in its usage operations (no second operation id, no second Schema); the producers and the two guards that read
 * a receipt name that path instead of reaching the observability package; and one recorder contribution is enough — a producer records a
 * receipt with the default `usagePlugin` absent, so budgets and pools keep reading the same entries a hosted profile
 * writes.
 */

/** Every module specifier a TypeScript source declares, as written. */
const specifiersOf = (text: string): ReadonlyArray<string> => [...text.matchAll(/(?:from|import)\s+'([^']+)'/gu)].map(match => match[1] ?? '')

const producers = [
  'plugins/models/src/models-plugin.ts',
  'plugins/agent-runtimes/src/turn.ts',
  'plugins/budgets/src/plugin.ts',
  'plugins/pools/src/plugin.ts',
] as const

/** The guards read a receipt's fields; the type is the contract's too, so the engine imports it from the same home. */
const typeConsumers = ['plugins/budgets/src/engine.ts'] as const

/**
 * The usage contract, as a hosted profile imports it: no observability plugin in the graph. The specifier is a value so
 * the assertion, not the bundler, reports a contract that has no home outside the observability plugin.
 */
const contractPath = '@notrecode/runtime-contracts/usage'

const sharedContract = Effect.tryPromise({
  try: () => import(contractPath),
  catch: error => error,
}).pipe(Effect.option)

/** A producer shaped like a model call: it reports what the call consumed and nothing else. */
const answer = defineOperation({
  id: 'test.model.answer',
  kind: 'mutation',
  description: 'Answer a prompt, like a model call. Runs only when the user or an agent turn asked for it.',
  input: Schema.Struct({ prompt: Schema.String }),
  output: Schema.String,
})

const repositoryOf = Effect.map(Path.Path, path => path.resolve(import.meta.dirname, '..', '..', '..'))

describe('the usage contract’s home', () => {
  it.effect('@notrecode/runtime-contracts/usage exports the one usage.record operation observability lists', () =>
    Effect.gen(function* () {
      const shared = yield* sharedContract
      assert.isTrue(Option.isSome(shared), 'the usage contract lives only in the observability plugin, so a profile without it cannot record usage')
      const contract = Option.getOrThrow(shared)
      assert.strictEqual(contract.usageRecord.id, 'usage.record')
      assert.strictEqual(contract.usageRecord.kind, 'mutation')
      // One object, not a parallel definition: a producer's invocation and a recorder's contribution must meet.
      assert.include(usageOperations, contract.usageRecord)
    }),
  )

  it.effect('the producers and both usage guards reach usage through the contract, not observability', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repository = yield* repositoryOf
      for (const producer of producers) {
        const specifiers = specifiersOf(yield* fs.readFileString(path.join(repository, producer)))
        assert.include(specifiers, contractPath, `${producer} records usage through the contract`)
        for (const rejected of ['@notrecode/usage', '@notrecode/usage/contracts'])
          assert.notInclude(specifiers, rejected, `${producer} must not reach the usage contract through ${rejected}`)
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('the budgets engine takes the receipt type from the contract, not observability', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repository = yield* repositoryOf
      for (const consumer of typeConsumers) {
        const specifiers = specifiersOf(yield* fs.readFileString(path.join(repository, consumer)))
        assert.include(specifiers, contractPath, `${consumer} reads the receipt type from the contract`)
        for (const rejected of ['@notrecode/usage', '@notrecode/usage/contracts'])
          assert.notInclude(specifiers, rejected, `${consumer} must not reach the receipt type through ${rejected}`)
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('a recorder contribution without observability', () => {
  const recorder = (receipts: Ref.Ref<ReadonlyArray<UsageEntry>>) =>
    definePlugin({
      id: 'test-recorder',
      version: '1.0.0',
      operations: [usageRecord],
      setup: Effect.succeed([
        contribute(usageRecord).impl({
          name: 'receipts',
          run: input =>
            Effect.gen(function* () {
              const entry: UsageEntry = {
                provider: input.provider,
                model: input.model,
                participant: input.participant ?? 'test:recorder',
                account: input.account ?? null,
                project: input.project ?? null,
                inputTokens: input.inputTokens,
                outputTokens: input.outputTokens,
                cachedTokens: input.cachedTokens,
                cacheWriteTokens: input.cacheWriteTokens ?? 0,
                reasoningTokens: input.reasoningTokens ?? 0,
                costMicros: input.costMicros,
                measured: input.measured,
                purpose: input.purpose ?? null,
                outcome: input.outcome ?? 'succeeded',
                durationMs: input.durationMs ?? null,
                ttftMs: input.ttftMs ?? null,
                reason: input.reason ?? null,
                at: 7,
              }
              yield* Ref.update(receipts, entries => [...entries, entry])

              return entry
            }),
        }),
      ]),
    })

  /** A producer that reports what it consumed and keeps its answer, exactly as a model plugin does. */
  const producer = definePlugin({
    id: 'test-model',
    version: '1.0.0',
    operations: [answer],
    setup: Effect.succeed([
      contribute(answer).impl({
        name: 'scripted',
        run: () =>
          invoke(usageRecord, {
            provider: 'scripted',
            model: 'scripted/default',
            inputTokens: 11,
            outputTokens: 3,
            cachedTokens: 2,
            cacheWriteTokens: 0,
            costMicros: 15,
            measured: true,
          }).pipe(
            // The tokens are spent either way: a recorder that is missing or broken must not lose the answer, and an
            // operation nobody implemented is not a `UsageStoreError` but a resolution defect.
            Effect.catch(() => Effect.void),
            Effect.as('ok'),
          ),
      }),
    ]),
  })

  it.effect('a model call records one receipt with no default recorder loaded', () =>
    Effect.gen(function* () {
      const receipts = yield* Ref.make<ReadonlyArray<UsageEntry>>([])
      const kernel = yield* makeKernel([recorder(receipts), producer])
      assert.strictEqual(yield* kernel.invoke(answer, { prompt: 'hi' }), 'ok')
      assert.deepStrictEqual(yield* Ref.get(receipts), [
        {
          provider: 'scripted',
          model: 'scripted/default',
          participant: 'test:recorder',
          account: null,
          project: null,
          inputTokens: 11,
          outputTokens: 3,
          cachedTokens: 2,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costMicros: 15,
          measured: true,
          purpose: null,
          outcome: 'succeeded',
          durationMs: null,
          ttftMs: null,
          reason: null,
          at: 7,
        },
      ])
      const loaded = (yield* kernel.generation).plugins.map(plugin => plugin.id)
      assert.notInclude(loaded, 'usage', 'the default recorder never loaded: the receipt came from the contribution alone')
    }),
  )

  it.effect('no recorder at all still answers the call, it just records nothing', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([producer])
      assert.strictEqual(yield* kernel.invoke(answer, { prompt: 'hi' }), 'ok')
    }),
  )
})
