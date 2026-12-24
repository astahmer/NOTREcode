import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { cliBundle } from '@notrecode/cli-testing/served'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'

describe('the database reader of the Node bundle', () => {
  it.live(
    'a bundle copied out of the checkout re-enters itself as the reader, answers each line, writes nothing and ends with its input',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-bundle-reader-' })
        const installed = path.join(scratch, 'installed')
        const filename = path.join(scratch, 'data.sqlite')
        yield* fs.copy(yield* cliBundle, installed)
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* sql`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)`
          yield* sql`INSERT INTO notes (body) VALUES ('first'), ('second')`
        }).pipe(Effect.provide(SqlitePlatform.open({ filename })))

        const requests = [
          { sql: 'SELECT body FROM notes WHERE id > ? ORDER BY id', params: [1] },
          { sql: 'DELETE FROM notes', params: [] },
          { sql: 'SELECT count(*) AS notes FROM notes', params: [] },
        ]
        const child = yield* spawner.spawn(
          ChildProcess.make('node', [path.join(installed, 'notre.mjs'), '__database-reader', filename], {
            cwd: installed,
            env: { NOTRECODE_HOME: path.join(scratch, 'home') },
            extendEnv: true,
            stdin: Stream.make(requests.map(request => `${JSON.stringify(request)}\n`).join('')).pipe(Stream.encodeText),
          }),
        )
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )

        assert.strictEqual(Number(exitCode), 0, stderr)
        const lines = stdout.trim().split('\n')
        assert.lengthOf(lines, 4, stdout)
        assert.deepStrictEqual([lines[0], lines[1], lines[3]], ['{"ready":true}', '{"rows":[{"body":"second"}]}', '{"rows":[{"notes":2}]}'])
        assert.match(lines[2] ?? '', /^\{"refused":/u, 'a write is refused')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One rolldown build when no other file of the run made it, a directory copy and one Node process.
    120_000,
  )
})
