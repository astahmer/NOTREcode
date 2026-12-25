import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { memoryUsageStore, UsageStore } from '../src/usage-store.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'
import { usagePlugin } from '../src/usage-plugin.ts'
import { usageImport, usageRequests } from '../src/usage-contracts.ts'

/** A DSH usage database as DSH writes it: the three tables this import reads, with one request of each shape. */
const dshFixture = (filename: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE requests (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER, message_id TEXT, turn INTEGER, step INTEGER,
      purpose TEXT NOT NULL, source TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
      started_at INTEGER NOT NULL, ended_at INTEGER, ttft_ms INTEGER, input INTEGER, cache_read INTEGER, cache_write INTEGER,
      output INTEGER, reasoning INTEGER, band INTEGER NOT NULL, status TEXT NOT NULL, stop_reason TEXT, error_code TEXT,
      merged_into TEXT, settled INTEGER NOT NULL
    )`
    yield* sql`CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, project TEXT, title TEXT, parent_session TEXT, subagent INTEGER NOT NULL, created_at INTEGER)`
    yield* sql`CREATE TABLE route_rates (provider TEXT NOT NULL, model TEXT NOT NULL, band INTEGER NOT NULL, input REAL NOT NULL, output REAL NOT NULL, cache_read REAL NOT NULL, cache_write REAL NOT NULL, PRIMARY KEY (provider, model, band))`
    yield* sql`INSERT INTO sessions (id, cwd, project, title, parent_session, subagent, created_at)
      VALUES ('session-1', '/src/app-threads/thread-1', 'app', 'Work', NULL, 0, 1000)`
    yield* sql`INSERT INTO route_rates (provider, model, band, input, output, cache_read, cache_write)
      VALUES ('claude_work', 'claude-opus-5-5', 0, 4, 20, 0.2, 5)`
    yield* sql`INSERT INTO route_rates (provider, model, band, input, output, cache_read, cache_write)
      VALUES ('codex-alex2', 'gpt-6.3-astra', 0, 1, 5, 0.1, 1.25)`
    // An answered agent call with cache reads and writes, an aborted subagent call, a priced failed call, and one failed
    // call with no tokens recorded. DSH's `input` is the uncached part of the prompt, except Vibe's, which DSH recorded whole.
    yield* sql`INSERT INTO requests (id, session_id, purpose, source, provider, model, started_at, ended_at, ttft_ms, input, cache_read, cache_write, output, reasoning, band, status, stop_reason, error_code, settled)
      VALUES ('req-1', 'session-1', 'agent', 'log', 'claude_work', 'claude-opus-5-5', 2000, 2600, 150, 100, 40, 10, 20, 5, 0, 'ok', 'toolUse', NULL, 1)`
    yield* sql`INSERT INTO requests (id, session_id, purpose, source, provider, model, started_at, ended_at, ttft_ms, input, cache_read, cache_write, output, reasoning, band, status, stop_reason, error_code, settled)
      VALUES ('req-2', 'session-1', 'subagent', 'log', 'codex-alex2', 'gpt-6.3-astra', 3000, NULL, NULL, 50, 0, 0, 10, 0, 0, 'aborted', NULL, NULL, 1)`
    yield* sql`INSERT INTO requests (id, session_id, purpose, source, provider, model, started_at, ended_at, ttft_ms, input, cache_read, cache_write, output, reasoning, band, status, stop_reason, error_code, settled)
      VALUES ('req-3', 'session-1', 'memory', 'live', 'vibe_work', 'deepseek-v4-1-flash-1017', 5000, 5100, 20, 10, 8, 0, 5, 0, 0, 'failed', NULL, 'overloaded', 1)`
    yield* sql`INSERT INTO requests (id, session_id, purpose, source, provider, model, started_at, ended_at, ttft_ms, input, cache_read, cache_write, output, reasoning, band, status, stop_reason, error_code, settled)
      VALUES ('req-4', 'session-1', 'compaction', 'log', 'claude_work', 'claude-opus-5-5', 4000, 4100, NULL, NULL, NULL, NULL, NULL, NULL, 0, 'failed', NULL, 'rate-limited', 1)`
  }).pipe(Effect.provide(SqlitePlatform.open({ filename, readonly: false })), Effect.orDie)

const stores: ReadonlyArray<readonly [string, () => Layer.Layer<UsageStore, unknown>]> = [
  ['memory', () => memoryUsageStore],
  ['sql', () => sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))],
]

const tempFile = (prefix: string, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = yield* fs.makeTempDirectoryScoped({ prefix })

    return path.join(dir, name)
  })

describe.each(stores)('usage.import on the %s store', (_, store) => {
  it.effect('maps a DSH usage database into entries with their project, purpose, outcome and list-price cost, once', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const filename = yield* tempFile('notre-usage-import-', 'usage.db')
        yield* dshFixture(filename)
        const kernel = yield* makeKernel([usagePlugin])

        const dry = yield* kernel.invoke(usageImport, { source: 'dsh', path: filename, dryRun: true }).pipe(withInvocation(human('local')))
        assert.deepInclude(dry, { dryRun: true, total: 3, imported: 3, skipped: 0, excluded: 1, from: 2000, to: 5000 })
        const before = yield* kernel.invoke(usageRequests, { limit: 10 }).pipe(withInvocation(human('local')))
        assert.strictEqual(before.total, 0, 'a dry run writes nothing')

        const first = yield* kernel.invoke(usageImport, { source: 'dsh', path: filename }).pipe(withInvocation(human('local')))
        assert.deepInclude(first, { imported: 3, skipped: 0, total: 3, excluded: 1 })
        // claude: 100×4 + 20×20 + 40×0.2 + 10×5 = 858 micros; codex: 50×1 + 10×5 = 100; the unpriced call is 0.
        assert.strictEqual(first.costMicros, 958)
        // A prompt here counts its cache reads and writes: claude's 100 + 40 + 10, codex's 50 and Vibe's whole 10.
        assert.deepInclude(first, { inputTokens: 210, outputTokens: 35, cachedTokens: 48, cacheWriteTokens: 10, reasoningTokens: 5 })

        const page = yield* kernel.invoke(usageRequests, { limit: 10 }).pipe(withInvocation(human('local')))
        assert.strictEqual(page.total, 3)
        const claude = page.requests.find(entry => entry.at === 2000)
        assert.deepInclude(claude ?? {}, {
          provider: 'claude-code',
          model: 'claude-code/claude-opus-5-5',
          participant: 'agent:dsh',
          thread: 'dsh:session-1',
          account: 'claude_work',
          project: '/src/app',
          inputTokens: 150,
          outputTokens: 20,
          cachedTokens: 40,
          cacheWriteTokens: 10,
          reasoningTokens: 5,
          costMicros: 858,
          measured: true,
          purpose: 'agent',
          outcome: 'succeeded',
          durationMs: 600,
          ttftMs: 150,
          reason: 'toolUse',
        })
        const codex = page.requests.find(entry => entry.at === 3000)
        assert.deepInclude(codex ?? {}, {
          provider: 'codex',
          model: 'codex/gpt-6.3-astra',
          purpose: 'agent',
          outcome: 'aborted',
          durationMs: null,
          ttftMs: null,
        })
        const unpriced = page.requests.find(entry => entry.at === 5000)
        assert.deepInclude(unpriced ?? {}, {
          provider: 'vibe-cli',
          model: 'vibe-cli/deepseek-v4-1-flash-1017',
          purpose: 'other',
          outcome: 'failed',
          measured: false,
          reason: 'overloaded',
          inputTokens: 10,
          cachedTokens: 8,
        })

        const again = yield* kernel.invoke(usageImport, { source: 'dsh', path: filename }).pipe(withInvocation(human('local')))
        assert.deepInclude(again, { imported: 0, skipped: 3 })
        const after = yield* kernel.invoke(usageRequests, { limit: 10 }).pipe(withInvocation(human('local')))
        assert.strictEqual(after.total, 3, 'a rerun adds nothing')
      }),
    ).pipe(Effect.provide(store()), Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a database that is not DSH usage, naming the missing tables and the fix', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const filename = yield* tempFile('notre-usage-import-other-', 'other.db')
        yield* Effect.orDie(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* sql`CREATE TABLE notes (id INTEGER PRIMARY KEY)`
          }).pipe(Effect.provide(SqlitePlatform.open({ filename, readonly: false }))),
        )
        const kernel = yield* makeKernel([usagePlugin])
        const error = yield* Effect.flip(kernel.invoke(usageImport, { source: 'dsh', path: filename }).pipe(withInvocation(human('local'))))
        assert.strictEqual(error._tag, 'UsageImportFailure')
        assert.include(error.message, 'missing tables')
        assert.include(error.hint, 'DSH_HOME')
      }),
    ).pipe(Effect.provide(store()), Effect.provide(NodeServices.layer)),
  )
})

describe('usage entries imported from DSH before prompts counted their cache', () => {
  it.effect('count each cache read and write in the prompt once the store opens, except Vibe rows and live ones', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const filename = yield* tempFile('notre-usage-dsh-prompt-', 'notrecode.sqlite')
        const withStore = <A, E>(use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
          Effect.gen(function* () {
            yield* UsageStore
            return yield* use(yield* SqlClient.SqlClient)
          }).pipe(Effect.provide(sqlUsageStore.pipe(Layer.provideMerge(SqliteClient.layer({ filename })))))
        yield* withStore(sql =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO usage_entries (provider, model, participant, input_tokens, output_tokens, cached_tokens, cache_write_tokens, cost_micros, measured, at, source, source_id)
              VALUES ('claude-code', 'claude-code/claude-opus-5-5', 'agent:dsh', 100, 20, 40, 10, 0, 1, 1, 'dsh', 'req-1'),
                     ('vibe-cli', 'vibe-cli/deepseek-v4-1-flash-1017', 'agent:dsh', 10, 5, 8, 0, 0, 1, 2, 'dsh', 'req-2'),
                     ('claude-code', 'claude-opus-5-5', 'agent:main', 150, 20, 40, 10, 0, 1, 3, NULL, NULL)`
            yield* sql`DELETE FROM _migrations WHERE plugin = 'observability' AND id = '012_usage_dsh_prompt_tokens'`
            // A home that has this step ahead has no hourly sums yet, nor their guard on the calls.
            yield* sql`DROP TRIGGER usage_hours_sealed`
          }),
        )
        const rows = yield* withStore(
          sql => sql<{ readonly at: number; readonly inputTokens: number }>`SELECT at, input_tokens AS "inputTokens" FROM usage_entries ORDER BY at`,
        )
        assert.deepStrictEqual(
          rows.map(row => [row.at, row.inputTokens]),
          [
            [1, 150],
            [2, 10],
            [3, 150],
          ],
        )
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})
