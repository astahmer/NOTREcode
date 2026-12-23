import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { cliBundle } from '@notrecode/cli-testing/served'
import { runChild } from '@notrecode/kernel-test/child'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Context, Deferred, Effect, FileSystem, Layer, Path, Ref } from 'effect'
import { SqlClient } from 'effect/sql'

/** The one-shot commands a person runs while a server starts; none of them needs that server or a database write. */
const commands = [['config', 'get', 'server.port'], ['doctor'], ['threads', 'list'], ['plugins', 'list']]

/**
 * A server mid-boot: its pid is recorded as live, its port accepts connections and never answers, and it holds the
 * home database's write lock (migrating). node:sqlite waits on that lock synchronously, 5 s per statement, then fails,
 * so a one-shot that tried to write (or opened a transaction, which begins IMMEDIATE) while the lock is still held
 * would fail or report `database is locked`. Each command must answer while the lock is held, from the bundle, and
 * never open a connection to the server it did not ask for. The time each takes is in verification/bench/one-shot-behind-writer.
 */
describe('one-shot commands behind a starting server, from the bundle', () => {
  it.live(
    'config get, doctor, threads list and plugins list answer while the server holds the write lock, and never connect to it',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-behind-server-' })
          const dist = yield* cliBundle

          const home = path.join(scratch, 'home')
          const work = path.join(scratch, 'project')
          yield* fs.makeDirectory(home)
          yield* fs.makeDirectory(work)
          const notre = (args: ReadonlyArray<string>) =>
            runChild({
              command: 'node',
              args: [path.join(dist, 'notre.mjs'), ...args],
              cwd: work,
              env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: work, NOTRECODE_SHARED_SERVER: 'off', NO_COLOR: '1' },
            })
          // A home a server already ran on: a thread in it, and every command run once, so each plugin those commands boot
          // has migrated. A plugin's first migration is a write that rightly waits for the server migrating beside it.
          const created = yield* notre(['threads', 'new', 'Used home', '--json'])
          assert.strictEqual(created.exitCode, 0, created.stderr)
          for (const args of commands) {
            const warmed = yield* notre(args)
            assert.strictEqual(warmed.exitCode, 0, `notre ${args.join(' ')} failed on an idle home: ${warmed.stderr}`)
          }

          const connections = yield* Ref.make(0)
          const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 })
          yield* server
            .run(() =>
              Effect.andThen(
                Ref.update(connections, count => count + 1),
                Effect.never,
              ),
            )
            .pipe(Effect.forkScoped)
          const port = server.address._tag === 'InetAddressV4' ? server.address.port : 0
          yield* fs.makeDirectory(path.join(home, 'servers'), { recursive: true })
          yield* fs.writeFileString(
            path.join(home, 'servers', 'served.json'),
            JSON.stringify({ schema: 2, pid: process.pid, url: `http://127.0.0.1:${port}`, startedAt: 1_796_000_000_000, safe: false, safeHint: null }),
          )
          yield* fs.writeFileString(path.join(home, 'servers', 'serve.lock'), String(process.pid))

          const held = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const writer = Context.get(yield* Layer.build(SqlitePlatform.open({ filename: path.join(home, 'data', 'notrecode.sqlite') })), SqlClient.SqlClient)
          yield* writer
            .withTransaction(
              Effect.gen(function* () {
                yield* writer`CREATE TABLE IF NOT EXISTS server_boot_hold (x INTEGER)`
                yield* Deferred.succeed(held, undefined)
                yield* Deferred.await(release)
              }),
            )
            .pipe(Effect.forkScoped)
          yield* Deferred.await(held)

          for (const args of commands) {
            const ran = yield* notre(args)
            assert.isFalse(yield* Deferred.isDone(release), 'the lock was let go before the command answered')
            assert.strictEqual(ran.exitCode, 0, `notre ${args.join(' ')} failed behind the starting server: ${ran.stderr}`)
            assert.notMatch(`${ran.stdout}${ran.stderr}`, /database is locked|SQLITE_BUSY/, `notre ${args.join(' ')} waited on the server's lock`)
            assert.strictEqual(yield* Ref.get(connections), 0, `notre ${args.join(' ')} connected to the starting server unasked`)
          }
          yield* Deferred.succeed(release, undefined)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // Bundles every plugin with rolldown, then runs nine real CLI processes.
    180_000,
  )
})
