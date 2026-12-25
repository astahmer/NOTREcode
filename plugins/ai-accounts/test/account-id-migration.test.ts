import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { rewriteAccountIdReferences } from '../src/account-id-sweep.ts'
import { migrations } from '../src/store.ts'

/**
 * The account id rename, as one boot of an existing home: `010-ai-accounts-slugs` moves every account whose id the old
 * default derivation made (`claude_work_<32 hex>`) to `<provider>-<label>` (`claude-v`), and the sweep follows the id
 * into every place that stored it (threads, runs, budgets, triggers, usage, provisioning receipts, config and profile
 * files, keeper records). A person's own id (`personal`) and one that already reads as its name (`codex-second`) stay.
 */

const hexV = 'c956f3cb410d4f93a9ea563e5c29c236'
const hexR = '9388d421aedf426ba60f5967e741c56b'
const hexA = '7a9c6979f1274df6803bfb5a21e06d00'

/** One `ai_accounts` row, at the columns a rename has to carry. */
const accountRow = (id: string, kind: string, displayName: string, provider: string | null, createdAt: number) =>
  `('${id}', '${kind}', '${displayName}', 'local', NULL, 0, NULL, ${provider === null ? 'NULL' : `'${provider}'`}, 1, 0, '[]', 0, ${createdAt})`

const INSERT_ACCOUNTS = `INSERT INTO ai_accounts (id, kind, display_name, host, profile_dir, profile_owned, secret, provider, enabled, priority, labels, allow_extra_usage, created_at) VALUES
  ${accountRow(`claude_work_${hexV}`, 'claude', 'Claude V', null, 1_000)},
  ${accountRow(`claude_work_${hexR}`, 'claude', 'Claude R', null, 1_001)},
  ${accountRow(`claude_work_${hexA}`, 'claude', 'Claude A', null, 1_002)},
  ${accountRow('opencode-go_work', 'api', 'OpenCode Go Work', 'opencode-go', 1_003)},
  ${accountRow('claude-default', 'claude', 'Claude (existing login)', null, 1_004)},
  ${accountRow('codex-second', 'codex', 'Codex Second', null, 1_005)},
  ${accountRow('personal', 'opencode', 'OpenCode (personal)', null, 1_006)}`

/** The tables other plugins own that stored the id, with one row each: seeds, not their real schemas. */
const OTHER_TABLES = [
  `CREATE TABLE usage_entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT)`,
  `INSERT INTO usage_entries (account) VALUES ('claude_work_${hexV}'), ('personal')`,
  `CREATE TABLE usage_hours (at INTEGER, account TEXT)`,
  `INSERT INTO usage_hours (at, account) VALUES (0, 'claude_work_${hexV}'), (1, 'personal')`,
  `CREATE TABLE ai_provision_receipts (id TEXT PRIMARY KEY, account TEXT)`,
  `INSERT INTO ai_provision_receipts (id, account) VALUES ('r1', 'claude_work_${hexR}')`,
  `CREATE TABLE messages (thread_id TEXT, seq INTEGER, parts TEXT)`,
  `INSERT INTO messages (thread_id, seq, parts) VALUES ('t1', 1, '[{"_tag":"Extension","kind":"agent-session","data":{"agent":"claude-code","sessionId":"s1","account":"claude_work_${hexV}"}}]')`,
  `CREATE TABLE runs (run_id TEXT PRIMARY KEY, input TEXT, snapshot TEXT, output TEXT)`,
  `INSERT INTO runs (run_id, input, snapshot, output) VALUES ('r1', '{"account":"claude_work_${hexR}"}', '{"agents":[{"account":"claude-default"}]}', '{"via":{"account":"opencode-go_work"}}')`,
  `CREATE TABLE budget_definitions (id TEXT PRIMARY KEY, budget TEXT, updated_at INTEGER)`,
  `INSERT INTO budget_definitions (id, budget, updated_at) VALUES ('b1', '{"metric":"quotaPercent","account":"claude_work_${hexA}"}', 0)`,
  `CREATE TABLE triggers (id TEXT PRIMARY KEY, action TEXT, conditions TEXT)`,
  `INSERT INTO triggers (id, action, conditions) VALUES ('tr1', '{"run":{"account":"claude_work_${hexA}"}}', '{}')`,
]

const config = (account: string) => `{"plugins":{"builtin":{"models":{"config":{"fallbacks":[{"model":"m","account":"${account}"}]}}}}}`

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-account-ids-' })
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
  yield* fs.makeDirectory(path.join(home, 'agent-runtimes', 'keepers'), { recursive: true })
  yield* fs.makeDirectory(path.join(project, '.notrecode'), { recursive: true })
  yield* fs.writeFileString(path.join(home, 'config.json'), config(`claude_work_${hexV}`))
  yield* fs.writeFileString(path.join(home, 'profiles', 'mine.json'), config(`claude_work_${hexR}`))
  yield* fs.writeFileString(path.join(home, 'profiles', 'untouched.json'), config('personal'))
  yield* fs.writeFileString(path.join(home, 'agent-runtimes', 'keepers', 'k1.json'), `{"runId":"r1","account":"claude_work_${hexA}"}`)
  yield* fs.writeFileString(path.join(project, '.notrecode', 'config.json'), config('opencode-go_work'))

  return { root, home, project, database: path.join(root, 'notrecode.sqlite') }
})

const ids = (sql: SqlClient.SqlClient) => sql<{ readonly id: string }>`SELECT id FROM ai_accounts ORDER BY id`.pipe(Effect.map(rows => rows.map(row => row.id)))

const column = (sql: SqlClient.SqlClient, table: string, name: string, where: string) =>
  sql.unsafe<{ readonly value: string }>(`SELECT ${name} AS value FROM ${table} WHERE ${where}`).pipe(Effect.map(rows => rows[0]?.value ?? ''))

describe('the account id migration', () => {
  it.effect(
    'renames the ids the old default derivation made, and every stored reference follows in the same boot',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dirs = yield* scratch
          const services = yield* Layer.build(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: dirs.database })))
          return yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            // The schema and rows an old home holds, then the change's migration: exactly what an upgrade sees.
            yield* migrate({ plugin: 'ai-accounts', migrations: migrations.slice(0, 3) })
            yield* sql.unsafe(INSERT_ACCOUNTS)
            yield* sql`INSERT INTO ai_accounts_state (account_id) SELECT id FROM ai_accounts`
            yield* sql`INSERT INTO ai_accounts_sticky (thread_id, kind, account_id, pinned) VALUES ('t1', 'claude', ${`claude_work_${hexR}`}, 1)`
            yield* sql`INSERT INTO ai_accounts_model_settings (account_id, settings) VALUES (${`claude_work_${hexV}`}, '{}')`
            for (const statement of OTHER_TABLES) yield* sql.unsafe(statement)

            const applied = yield* migrate({ plugin: 'ai-accounts', migrations: migrations.slice(0, 4) })
            assert.deepStrictEqual(applied, ['010-ai-accounts-slugs'], 'only the slug migration is pending')
            assert.deepStrictEqual(yield* ids(sql), [
              'claude-a',
              'claude-existing-login',
              'claude-r',
              'claude-v',
              'codex-second',
              'opencode-go-work',
              'personal',
            ])

            // The references inside the accounts plugin's own tables moved with the ids.
            assert.strictEqual(yield* column(sql, 'ai_accounts_sticky', 'account_id', `thread_id = 't1'`), 'claude-r')
            assert.strictEqual(yield* column(sql, 'ai_accounts_model_settings', 'account_id', '1 = 1'), 'claude-v')
            assert.strictEqual(yield* column(sql, 'usage_entries', 'account', 'seq = 1'), 'claude-v')
            assert.strictEqual(yield* column(sql, 'usage_entries', 'account', 'seq = 2'), 'personal', 'a person’s own id is untouched')
            assert.strictEqual(yield* column(sql, 'ai_provision_receipts', 'account', `id = 'r1'`), 'claude-r')

            // The mapping is what the sweep reads: the rest of the references follow, then it is cleared.
            const swept = yield* rewriteAccountIdReferences({ home: dirs.home, project: dirs.project })
            assert.strictEqual(swept.files, 4, 'the home config, two profiles and the keeper record; the project config too')
            const pending = yield* sql`SELECT old_id FROM ai_account_ids`
            assert.deepStrictEqual(pending, [], 'the mapping is consumed')

            // The sums of the usage plugin follow its calls, or the calls stored next would count under a second name.
            assert.strictEqual(yield* column(sql, 'usage_hours', 'account', 'at = 0'), 'claude-v')
            assert.strictEqual(yield* column(sql, 'usage_hours', 'account', 'at = 1'), 'personal')

            const messages = yield* column(sql, 'messages', 'parts', '1 = 1')
            assert.notInclude(messages, 'claude_work_', 'the thread marker names the new id')
            assert.include(messages, '"claude-v"')
            const runs = yield* column(sql, 'runs', 'input', `run_id = 'r1'`)
            assert.include(runs, '"claude-r"')
            assert.include(yield* column(sql, 'runs', 'snapshot', `run_id = 'r1'`), '"claude-existing-login"')
            assert.include(yield* column(sql, 'runs', 'output', `run_id = 'r1'`), '"opencode-go-work"')
            assert.include(yield* column(sql, 'budget_definitions', 'budget', `id = 'b1'`), '"claude-a"')
            assert.include(yield* column(sql, 'triggers', 'action', `id = 'tr1'`), '"claude-a"')

            const homeConfig = yield* fs.readFileString(path.join(dirs.home, 'config.json'))
            assert.include(homeConfig, '"claude-v"')
            assert.notInclude(homeConfig, 'claude_work_')
            assert.include(yield* fs.readFileString(path.join(dirs.home, 'profiles', 'mine.json')), '"claude-r"')
            assert.include(yield* fs.readFileString(path.join(dirs.home, 'agent-runtimes', 'keepers', 'k1.json')), '"claude-a"')
            assert.include(yield* fs.readFileString(path.join(dirs.project, '.notrecode', 'config.json')), '"opencode-go-work"')
            assert.include(
              yield* fs.readFileString(path.join(dirs.home, 'profiles', 'untouched.json')),
              '"personal"',
              'a file with no old id is left as it was',
            )

            // A second boot has nothing to do and touches no row.
            const again = yield* rewriteAccountIdReferences({ home: dirs.home, project: dirs.project })
            assert.strictEqual(again.files, 0)
          }).pipe(Effect.provideContext(services))
        }),
      ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})
