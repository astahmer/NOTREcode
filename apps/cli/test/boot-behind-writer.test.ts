import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { configGet } from '@notrecode/config/contracts'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { ConfigProvider, Context, Deferred, Effect, Layer, Option } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import { installationDoctor } from '@notrecode/runtime-contracts/doctor'
import { cliRuntimeLayer } from '../src/profile.ts'
import { scratch } from '@notrecode/cli-testing/scratch'

/** One statement a boot ran: its SQL, and the fiber context it ran in, to ask afterwards whether a transaction was open. */
interface Seen {
  readonly sql: string
  readonly context: Context.Context<never>
}

/** Statements that take SQLite's write lock outside a transaction. `CREATE … IF NOT EXISTS` on an existing object does not. */
const writes = /^\s*(INSERT|UPDATE|DELETE|REPLACE|ALTER|DROP|CREATE (?!(TABLE|INDEX|UNIQUE INDEX|TRIGGER|VIEW|VIRTUAL TABLE) IF NOT EXISTS))/i

/**
 * A one-shot command boots every built-in on the home's database while a `notre serve` that is starting (or migrating
 * after an update) holds the write lock. node:sqlite waits synchronously on a busy database, 5 s per statement and
 * blocking the whole process, and a transaction on a writable client begins IMMEDIATE, so it takes the lock even to
 * read. A plugin that writes, or reads inside a transaction, at setup or on every guarded call stalls `notre config get`,
 * `notre doctor` or `notre threads list` behind that server. A warm boot must therefore run no write and no transaction.
 */
describe('a one-shot boot behind a writer', () => {
  it.live(
    'a warm boot runs no write and opens no transaction, and answers while another process holds the write lock',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const runtime = Layer.unwrap(cliRuntimeLayer({ project: dirs.project, scripted: undefined })).pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: dirs.home } })))),
        )
        const oneShot = Effect.gen(function* () {
          const kernel = yield* Kernel
          const port = yield* kernel.invoke(configGet, { key: 'server.port' })
          const threads = yield* kernel.invoke(threadsList, {})
          yield* kernel.invoke(installationDoctor, {})
          yield* kernel.invokeEncoded('plugins.list', {})

          return { settings: port.settings.length, threads: threads.threads.length, client: yield* SqlClient.SqlClient }
        })
        // First boot: migrations, the handle key and a thread, as a home that has been used.
        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(threadsCreate, { title: 'used' })
        }).pipe(Effect.provide(runtime))

        const seen: Array<Seen> = []
        const watch: Statement.Transformer = (statement, _constructor, fiber) =>
          Effect.sync(() => {
            seen.push({ sql: statement.compile()[0], context: fiber.context })
            return statement
          })
        const warm = yield* oneShot.pipe(Effect.provide(runtime), Effect.provideService(Statement.CurrentTransformer, watch))
        assert.strictEqual(warm.threads, 1)
        assert.isAbove(seen.length, 0, 'the transformer saw no statement, so this test watched nothing')
        const written = seen.filter(entry => writes.test(entry.sql)).map(entry => entry.sql.slice(0, 120))
        assert.deepStrictEqual(written, [], 'a warm boot wrote to the database')
        const inTransaction = seen
          .filter(entry => Option.isSome(Context.getOption(entry.context, warm.client.transactionService)))
          .map(entry => entry.sql.slice(0, 120))
        assert.deepStrictEqual(inTransaction, [], 'a warm boot opened a transaction, which takes the write lock even to read')

        const held = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const writer = Context.get(yield* Layer.build(SqlitePlatform.open({ filename: `${dirs.home}/data/notrecode.sqlite` })), SqlClient.SqlClient)
        yield* writer
          .withTransaction(
            Effect.gen(function* () {
              yield* writer`CREATE TABLE IF NOT EXISTS writer_hold (x INTEGER)`
              yield* Deferred.succeed(held, undefined)
              yield* Deferred.await(release)
            }),
          )
          .pipe(Effect.forkScoped)
        yield* Deferred.await(held)
        const answered = yield* oneShot.pipe(Effect.provide(runtime))
        assert.isFalse(yield* Deferred.isDone(release), 'the writer let go before the one-shot answered')
        yield* Deferred.succeed(release, undefined)
        assert.strictEqual(answered.threads, 1)
        assert.strictEqual(answered.settings, 1)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Three cold runtime boots of every built-in.
    30_000,
  )
})
