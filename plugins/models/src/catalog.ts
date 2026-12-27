import { Clock, Effect, Option, Ref, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import type { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'
import { type CatalogRefresh, CatalogRefreshFailed, type ModelLimits, type Price } from './contracts.ts'
import { dollarsPerMillion } from './provider.ts'

/** One model the catalog knows: what a call may take and give back, and what it costs. */
export interface CatalogRow {
  readonly id: string
  readonly limits: ModelLimits
  readonly price: Price | null
  /** When the price was read from its source (epoch milliseconds). */
  readonly pricedAt?: number
}

const ModelsDevDocument = Schema.Record(Schema.String, Schema.Json)
const ModelsDevProvider = Schema.Struct({ models: Schema.Record(Schema.String, Schema.Unknown) })
const ModelsDevModel = Schema.Struct({
  limit: Schema.optionalKey(
    Schema.Struct({
      context: Schema.Number,
      output: Schema.optionalKey(Schema.Number),
    }),
  ),
  cost: Schema.optionalKey(
    Schema.Struct({
      input: Schema.Number,
      output: Schema.Number,
      cache_read: Schema.optionalKey(Schema.Number),
    }),
  ),
})

const positiveInteger = (value: number | undefined): number | null => (value !== undefined && Number.isInteger(value) && value > 0 ? value : null)

/** What one models.dev document yielded: the rows this build understood, and how many entries it skipped. */
interface ModelsDevCatalog {
  readonly rows: ReadonlyArray<CatalogRow>
  readonly skipped: number
}

/**
 * Reads a models.dev document for the given providers. Each model is decoded on its own: the document gains fields all
 * the time and one entry this build cannot read must never hide the rest. `skipped` counts those entries, so a refresh
 * can say how much it understood.
 */
const fromModelsDev = (input: { readonly document: Schema.Json; readonly providers: Iterable<string> }): ModelsDevCatalog => {
  const document = Schema.decodeUnknownOption(ModelsDevDocument)(input.document)
  if (Option.isNone(document)) return { rows: [], skipped: 0 }
  const rows: Array<CatalogRow> = []
  let skipped = 0
  for (const provider of input.providers) {
    const decoded = Schema.decodeUnknownOption(ModelsDevProvider)(document.value[provider])
    // Without a model list there is nothing to count: the provider is simply absent from the catalog.
    if (Option.isNone(decoded)) continue
    for (const [name, entry] of Object.entries(decoded.value.models)) {
      const model = Schema.decodeUnknownOption(ModelsDevModel)(entry)
      if (Option.isNone(model)) {
        skipped++
        continue
      }
      const contextWindow = positiveInteger(model.value.limit?.context)
      if (contextWindow === null) {
        skipped++
        continue
      }
      const maxOutputTokens = positiveInteger(model.value.limit?.output)
      const cost = model.value.cost
      rows.push({
        id: `${provider}/${name}`,
        limits: { contextWindow, maxOutputTokens },
        price: cost === undefined ? null : dollarsPerMillion(cost.input, cost.output, cost.cache_read ?? cost.input),
      })
    }
  }
  return { rows, skipped }
}

/** One row of the generated snapshot: id, context window, max output, then the three prices (micro-dollars per million). */
export type SnapshotRow = readonly [
  id: string,
  contextWindow: number,
  maxOutputTokens: number | null,
  inputPerMillion: number | null,
  outputPerMillion: number | null,
  cachedInputPerMillion: number | null,
]

/** The day {@link publishedRows} were read. */
const publishedAt = Date.UTC(2026, 10, 30)

/**
 * Rows for the models this package's own catalogs offer and models.dev does not carry: the legacy ids an upstream keeps
 * serving while its pricing page has moved on. They live here and not in `catalog-snapshot.ts`, because
 * `node --run models:snapshot` rewrites that file from models.dev and a refresh would drop whatever was added to it. A
 * snapshot row for the same id wins over one of these, so a refreshed models.dev always refreshes these numbers too.
 * Each is `[id, context window, maximum output, input, output, cached input]` in the units a snapshot row uses, with the
 * page and the day it was read.
 */
const publishedRows: ReadonlyArray<SnapshotRow> = [
  // https://platform.claude.com/docs/en/about-claude/pricing and .../models/overview (read 2026-11-30):
  // $15 in / $75 out / $1.50 cache read per million tokens, 200K context, 32K maximum output.
  ['anthropic/claude-opus-4-1', 200_000, 32_000, 15_000_000, 75_000_000, 1_500_000],
  // https://platform.openai.com/docs/models/gpt-5-codex (read 2026-11-30, off the current pricing page):
  // $1.25 in / $10 out / $0.125 cached per million tokens, 400 000 context, 128 000 maximum output.
  ['openai/gpt-5-codex', 400_000, 128_000, 1_250_000, 10_000_000, 125_000],
  // https://api-docs.deepseek.com/quick_start/pricing/ (read 2026-11-30) now lists only `deepseek-flash` and
  // `deepseek-v4-pro`: the legacy ids keep the peak rates `deepseek.ts` recorded from that page on 2026-11-29
  // ($0.28 / $0.42 / $0.028). Their windows are the ones OpenRouter routes for the same model
  // (`openrouter/deepseek/deepseek-chat`, 163 840 tokens; `openrouter/deepseek/deepseek-r1-0528`, 32 000 output).
  ['deepseek/deepseek-chat', 163_840, 16_000, 280_000, 420_000, 28_000],
  ['deepseek/deepseek-reasoner', 163_840, 32_000, 280_000, 420_000, 28_000],
]

/** The bundled rows as a catalog. The generator writes all three prices or none. */
const rowsOfSnapshot = (rows: ReadonlyArray<SnapshotRow>, pricedAt: number): ReadonlyMap<string, CatalogRow> =>
  new Map(
    rows.map(([id, contextWindow, maxOutputTokens, inputPerMillion, outputPerMillion, cachedInputPerMillion]) => [
      id,
      {
        id,
        limits: { contextWindow, maxOutputTokens },
        price:
          inputPerMillion === null || outputPerMillion === null
            ? null
            : cachedInputPerMillion === null
              ? { inputPerMillion, outputPerMillion }
              : { inputPerMillion, outputPerMillion, cachedInputPerMillion },
        pricedAt,
      },
    ]),
  )

/**
 * The public price of the model a call ran on. An official CLI records its own name as the provider (`codex/gpt-5.6`),
 * so the model's maker is tried after the recorded name. A name no list carries has no price.
 */
const pricedRowOf = (rows: ReadonlyMap<string, CatalogRow>, call: { readonly provider: string; readonly model: string }) => {
  // Claude Code marks the 1M context window in the name.
  const model = call.model.replace(/\[1m\]$/, '')
  const bare = model.slice(model.lastIndexOf('/') + 1)
  // Some routers write 4.5 where Anthropic writes 4-5.
  const maker = bare.startsWith('claude-') ? `anthropic/${bare.replaceAll('.', '-')}` : /^(gpt-|o\d)/.test(bare) ? `openai/${bare}` : model
  // A dated release (`-20250929`) costs what its model costs.
  return [model, `${call.provider}/${model}`, maker, maker.replace(/-\d{8}$/, '')].map(id => rows.get(id)).find(row => row !== undefined && row.price !== null)
}

interface StoredRow {
  readonly id: string
  readonly context_window: number
  readonly max_output: number | null
  readonly input_pm: number | null
  readonly output_pm: number | null
  readonly cached_pm: number | null
  readonly fetched_at: number
}

const StoredRow = Schema.Struct({
  id: Schema.String,
  context_window: Schema.Number,
  max_output: Schema.NullOr(Schema.Number),
  input_pm: Schema.NullOr(Schema.Number),
  output_pm: Schema.NullOr(Schema.Number),
  cached_pm: Schema.NullOr(Schema.Number),
  fetched_at: Schema.Number,
})

const createTable = (sql: SqlClient.SqlClient) =>
  sql`CREATE TABLE IF NOT EXISTS models_catalog (
    id TEXT PRIMARY KEY,
    context_window INTEGER NOT NULL,
    max_output INTEGER,
    input_pm INTEGER,
    output_pm INTEGER,
    cached_pm INTEGER,
    fetched_at INTEGER NOT NULL
  )`

/**
 * What the last refresh stored. The table is created on the first read or refresh, never at boot: an installation that
 * never asks about a model writes nothing.
 */
const storedRows = Effect.fn('stored rows')(function* (sql: SqlClient.SqlClient) {
  yield* createTable(sql)
  const rows = yield* sql<StoredRow>`SELECT id, context_window, max_output, input_pm, output_pm, cached_pm, fetched_at FROM models_catalog`

  const catalog = new Map<string, CatalogRow>()
  for (const raw of rows) {
    const row = Schema.decodeUnknownOption(StoredRow)(raw)
    if (Option.isNone(row)) continue
    const contextWindow = positiveInteger(row.value.context_window)
    if (contextWindow === null) continue
    catalog.set(row.value.id, {
      id: row.value.id,
      limits: { contextWindow, maxOutputTokens: positiveInteger(row.value.max_output ?? undefined) },
      price:
        row.value.input_pm === null || row.value.output_pm === null
          ? null
          : row.value.cached_pm === null
            ? { inputPerMillion: row.value.input_pm, outputPerMillion: row.value.output_pm }
            : { inputPerMillion: row.value.input_pm, outputPerMillion: row.value.output_pm, cachedInputPerMillion: row.value.cached_pm },
      pricedAt: row.value.fetched_at,
    })
  }
  return catalog
})

const storeRows = Effect.fn('store rows')(function* (sql: SqlClient.SqlClient, rows: ReadonlyArray<CatalogRow>, fetchedAt: number) {
  yield* createTable(sql)
  yield* Effect.forEach(
    rows,
    row =>
      sql`INSERT INTO models_catalog (id, context_window, max_output, input_pm, output_pm, cached_pm, fetched_at)
          VALUES (${row.id}, ${row.limits.contextWindow}, ${row.limits.maxOutputTokens}, ${row.price?.inputPerMillion ?? null},
            ${row.price?.outputPerMillion ?? null}, ${row.price?.cachedInputPerMillion ?? null}, ${fetchedAt})
          ON CONFLICT(id) DO UPDATE SET context_window = excluded.context_window, max_output = excluded.max_output,
            input_pm = excluded.input_pm, output_pm = excluded.output_pm, cached_pm = excluded.cached_pm, fetched_at = excluded.fetched_at`,
    { discard: true },
  )
})

interface CatalogShape {
  /** Every model the snapshot or the last refresh knows; the two reads happen once, then the map is kept. */
  readonly rows: Effect.Effect<ReadonlyMap<string, CatalogRow>, SqlError>
  readonly refresh: Effect.Effect<CatalogRefresh, CatalogRefreshFailed | SqlError>
}

interface CatalogOptions {
  readonly url: string
  /** Absent in a kernel without storage: the refresh then lives until the plugin generation ends. */
  readonly sql: Option.Option<SqlClient.SqlClient>
  /** Absent in a kernel without an HTTP client: only reading the bundled snapshot works. */
  readonly http: Option.Option<HttpClient.HttpClient>
}

const corruptStoreHint = 'Check that the database under NOTRECODE_HOME is writable, or keep using the bundled snapshot.'

/**
 * The model catalog: the bundled models.dev snapshot, overridden by whatever the last `models.catalog.refresh` stored.
 * Neither read happens in setup (golden rule 10): the snapshot module loads on first use, the table is created on the
 * first read or refresh.
 */
const create = Effect.fn('models create')(function* (options: CatalogOptions) {
  const load = yield* Effect.cached(
    Effect.gen(function* () {
      const generated = (yield* Effect.promise(() => import('./catalog-snapshot.ts'))).catalogSnapshot
      // A published row fills a model models.dev misses; a snapshot row for the same id wins over it.
      const snapshot = new Map([...rowsOfSnapshot(publishedRows, publishedAt), ...rowsOfSnapshot(generated.rows, generated.fetchedAt)])
      if (Option.isNone(options.sql)) return snapshot
      const stored = yield* storedRows(options.sql.value)

      return stored.size === 0 ? snapshot : new Map([...snapshot, ...stored])
    }),
  )
  const cache = yield* Ref.make(load)

  const refresh = Effect.gen(function* () {
    const http = options.http
    if (Option.isNone(http)) {
      return yield* new CatalogRefreshFailed({
        message: `no HTTP client is available to read ${options.url}`,
        hint: 'Provide an HttpClient (the CLI and web profiles do).',
      })
    }
    const unreachable = (error: unknown) =>
      new CatalogRefreshFailed({
        message: `could not read ${options.url}: ${String(error)}`,
        hint: 'Check models.catalog.url, or keep using the bundled snapshot.',
      })
    const fetched = yield* Effect.gen(function* () {
      const response = yield* HttpClient.filterStatusOk(http.value).get(options.url)
      return yield* HttpClientResponse.schemaBodyJson(ModelsDevDocument)(response)
    }).pipe(
      Effect.catchTag('HttpClientError', error => Effect.fail(unreachable(error.reason._tag))),
      Effect.catchTag('SchemaError', error => Effect.fail(unreachable(error.message))),
    )
    const decoded = fromModelsDev({ document: fetched, providers: ModelCatalog.knownProviderIds })
    const fetchedAt = yield* Clock.currentTimeMillis
    if (Option.isSome(options.sql)) {
      yield* storeRows(options.sql.value, decoded.rows, fetchedAt).pipe(
        Effect.catchTag('SqlError', error =>
          Effect.fail(new CatalogRefreshFailed({ message: `could not store the catalog: ${error.message}`, hint: corruptStoreHint })),
        ),
      )
      // The next read merges the stored rows over the snapshot again, so a second refresh never stacks.
      yield* Ref.set(cache, load)
    }

    return {
      models: decoded.rows.length,
      skipped: decoded.skipped,
      fetchedAt,
      source: Option.isNone(options.sql) ? 'models.dev (memory only)' : 'models.dev (sqlite)',
    } satisfies CatalogRefresh
  })

  return {
    rows: Effect.flatMap(Ref.get(cache), load => load),
    refresh,
  } satisfies CatalogShape
})

/**
 * The model catalog of an installation: the bundled models.dev snapshot, overridden by whatever the last
 * `models.catalog.refresh` stored. A namespace class because every member is a cohesive catalog helper, not a seam
 * (`ModelCatalog.make` is the one to call; the rest exist for the generator and the refresh).
 */
export class ModelCatalog {
  /**
   * The providers this package ships a plugin for, and the only ones whose models.dev entries the bundled snapshot
   * keeps: any other provider's models reach `models.list` through its own catalog, or not at all.
   */
  static readonly knownProviderIds: ReadonlySet<string> = new Set(['anthropic', 'openai', 'deepseek', 'openrouter', 'opencode-go', 'mistral'])
  /**
   * Where `models.catalog.refresh` reads by default: models.dev publishes its catalog as one MIT-licensed document.
   * Refreshing the bundled rows is the same URL: `node --run models:snapshot` rewrites `catalog-snapshot.ts` from it
   * (`node --run models:snapshot ../api.json` from a saved copy), then commit the file with its new `fetchedAt`. A model
   * models.dev has dropped while its provider still serves it goes in `publishedRows` above, with the page and the day
   * it was read, so the next snapshot refresh keeps it.
   */
  static readonly defaultUrl = 'https://models.dev/api.json'
  static readonly fromModelsDev = fromModelsDev
  static readonly rowsOfSnapshot = rowsOfSnapshot
  static readonly pricedRowOf = pricedRowOf
  static readonly make = create
}
