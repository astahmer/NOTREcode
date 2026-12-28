import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { HttpServer, HttpServerResponse } from 'effect/http'
import { SqlClient } from 'effect/sql'
import { anthropicProvider } from '../src/anthropic.ts'
import { ModelCatalog } from '../src/catalog.ts'
import { modelsCatalogRefresh, modelsLimits, modelsList } from '../src/contracts.ts'
import { modelsCatalogCost } from '../src/cost-contracts.ts'
import { entries } from '../src/exposures.ts'
import { opencodeGoProvider } from '../src/opencode-go.ts'
import { scriptedModels } from '../src/scripted.ts'
import { modelsKernel } from './harness.ts'

const database = SqliteClient.layer({ filename: ':memory:' })

/** A real HTTP server answering one JSON document, standing in for models.dev. */
const servingJson = (body: Schema.Json, status = 200) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(NodeHttpServer.layerTest)
    return yield* Effect.gen(function* () {
      yield* HttpServer.serveEffect(HttpServerResponse.json(body, { status }))
      return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
    }).pipe(Effect.provideContext(context))
  })

describe('models.dev catalog decoding', () => {
  it.effect('keeps the models it can read, skips the others and converts dollars per million to micro-dollars', () =>
    Effect.sync(() => {
      const decoded = ModelCatalog.fromModelsDev({
        providers: ['anthropic'],
        document: {
          anthropic: {
            models: {
              good: { limit: { context: 200_000, output: 64_000 }, cost: { input: 0.15, output: 0.6, cache_read: 0.003 } },
              'no-limit': { name: 'a model entry with no limit' },
              'bad-cost': { limit: { context: 1_000 }, cost: { input: 'x', output: 1 } },
            },
          },
        },
      })
      assert.deepStrictEqual(decoded.rows, [
        {
          id: 'anthropic/good',
          limits: { contextWindow: 200_000, maxOutputTokens: 64_000 },
          price: { inputPerMillion: 150_000, outputPerMillion: 600_000, cachedInputPerMillion: 3_000 },
        },
      ])
      assert.strictEqual(decoded.skipped, 2)
    }),
  )
})

describe('the bundled snapshot', () => {
  it.effect('models.list fills context window and max output, and keeps the hand price over the catalog one', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([anthropicProvider(), opencodeGoProvider()])
      const listed = yield* kernel.invoke(modelsList, {})
      const opus = listed.find(model => model.id === 'anthropic/claude-opus-4-5')
      assert.strictEqual(opus?.contextWindow, 200_000)
      assert.strictEqual(opus?.maxOutputTokens, 64_000)
      assert.strictEqual(opus?.price?.inputPerMillion, 5_000_000, 'the provider hand price wins over the catalog one')
      const flash = listed.find(model => model.id === 'opencode-go/deepseek-v4.1-flash')
      assert.strictEqual(flash?.contextWindow, 1_000_000)
      assert.strictEqual(flash?.maxOutputTokens, 384_000)
    }),
  )

  it.effect('models.limits answers for a model the snapshot knows and null for one it does not', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([scriptedModels({ turns: [] })])
      assert.isNull(yield* kernel.invoke(modelsLimits, { model: 'scripted/default' }))
      assert.deepStrictEqual(yield* kernel.invoke(modelsLimits, { model: 'anthropic/claude-opus-4-5' }), {
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
      })
    }),
  )
})

describe('models.catalog.cost', () => {
  it.effect('prices cached tokens as cached, finds the maker behind a CLI name, and answers null for a model with no price', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([scriptedModels({ turns: [] })])
      const tokens = { inputTokens: 1_000_000, cachedTokens: 600_000, cacheWriteTokens: 200_000, outputTokens: 100_000 }
      const { costs, pricedAt } = yield* kernel.invoke(modelsCatalogCost, {
        calls: [
          { provider: 'anthropic', model: 'anthropic/claude-opus-4-5', ...tokens },
          { provider: 'claude-code', model: 'claude-opus-4.5[1m]', ...tokens },
          { provider: 'codex', model: 'codex/gpt-5.6', ...tokens },
          { provider: 'someone', model: 'no-such-model', ...tokens },
        ],
      })
      // Opus 4.5: 200k uncached at $5, 600k read at $0.50, 200k written at $6.25, 100k out at $25 a million.
      // GPT-5.6: the same input prices, and $30 a million out.
      assert.deepStrictEqual(costs, [5_050_000, 5_050_000, 5_550_000, null])
      assert.isNotNull(pricedAt)
      const spec = entries.flatMap(entry => (entry._tag === 'Tool' && entry.operation === 'models.catalog.cost' ? [entry.render] : []))[0]
      const screen = spec === undefined ? null : renderOutput({ spec, output: { costs, pricedAt: 0 }, now: 0 })
      assert.deepStrictEqual(
        screen?.lines.map(line => line.text),
        ['$5.05', '$5.05', '$5.55', '?', 'estimate at the public API prices of 1970-01-01T00:00:00.000Z'],
      )
      assert.deepStrictEqual(yield* kernel.invoke(modelsCatalogCost, { calls: [{ provider: 'x', model: 'y', ...tokens }] }), { costs: [null], pricedAt: null })
    }),
  )
})

describe('models.catalog.refresh', () => {
  it.effect('boot creates no catalog table: the first read or refresh does', () =>
    Effect.gen(function* () {
      yield* modelsKernel([anthropicProvider()])
      const sql = yield* SqlClient.SqlClient
      assert.lengthOf(yield* sql`SELECT name FROM sqlite_master WHERE name = 'models_catalog'`, 0)
    }).pipe(Effect.provide(database)),
  )

  it.live('reads the configured URL, stores it and keeps it for the next kernel; a broken URL keeps what is known', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-catalog-' })
      const file = SqliteClient.layer({ filename: path.join(dir, 'catalog.db') })
      const document = { anthropic: { models: { 'claude-opus-4-5': { limit: { context: 1_234 }, cost: { input: 1, output: 2 } } } } }
      const address = yield* servingJson(document)

      yield* Effect.gen(function* () {
        const kernel = yield* modelsKernel([anthropicProvider()], { catalog: { url: `${address}/api.json` } })
        const refreshed = yield* kernel.invoke(modelsCatalogRefresh, {})
        assert.deepInclude(refreshed, { models: 1, skipped: 0 })
        assert.include(refreshed.source, 'sqlite')
        assert.isAbove(refreshed.fetchedAt, 0)
        assert.strictEqual((yield* kernel.invoke(modelsLimits, { model: 'anthropic/claude-opus-4-5' }))?.contextWindow, 1_234)
      }).pipe(Effect.provide(Layer.merge(file, NodeServices.layer)))

      yield* Effect.gen(function* () {
        const kernel = yield* modelsKernel([anthropicProvider()])
        assert.strictEqual(
          (yield* kernel.invoke(modelsLimits, { model: 'anthropic/claude-opus-4-5' }))?.contextWindow,
          1_234,
          'the next kernel reads what the refresh stored',
        )
        assert.strictEqual(
          (yield* kernel.invoke(modelsLimits, { model: 'anthropic/claude-sonnet-5-5' }))?.contextWindow,
          1_000_000,
          'the bundled snapshot still answers for a model the refresh did not list',
        )
      }).pipe(Effect.provide(Layer.merge(file, NodeServices.layer)))

      const broken = yield* servingJson({}, 500)
      yield* Effect.gen(function* () {
        const kernel = yield* modelsKernel([anthropicProvider()], { catalog: { url: `${broken}/api.json` } })
        const error = yield* Effect.flip(kernel.invoke(modelsCatalogRefresh, {}))
        assert.strictEqual(error._tag, 'CatalogRefreshFailed')
        assert.include(error.hint, 'models.catalog.url')
        assert.strictEqual((yield* kernel.invoke(modelsLimits, { model: 'anthropic/claude-opus-4-5' }))?.contextWindow, 1_234)
      }).pipe(Effect.provide(Layer.merge(file, NodeServices.layer)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
