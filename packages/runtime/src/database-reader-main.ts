/**
 * Long database reads in a process of their own (`database-reader.ts`): opens the file read-only, reads one request per
 * line on stdin and prints one answer per line. It never writes and never copies the log: SQLite 3.7.0 to 3.51.2 can
 * damage a file when two connections do that at the same instant (sqlite.org/wal.html, section 11). It ends with its stdin,
 * so it does not outlive the server.
 *
 *   node database-reader-main.ts <file>            (a source checkout)
 *   notre __database-reader <file>                 (a shipped bundle, re-entering itself)
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { OwnChild } from '@notrecode/host/own-child'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Console, Effect, Schema, Stdio, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { databaseReaderEntry, type ReaderLine, ReadRequest } from './database-reader-lines.ts'

const decodeRequest = Schema.decodeEffect(Schema.fromJsonString(ReadRequest))

// Rows are what SQLite handed back, so there is nothing to encode but the line itself.
const print = (line: ReaderLine) => Console.log(JSON.stringify(line))

const serve = Effect.fn('database reader serve')(function* (requests: Stream.Stream<string, unknown>) {
  const sql = yield* SqlClient.SqlClient
  yield* print({ ready: true })
  yield* requests.pipe(
    Stream.runForEach(line =>
      decodeRequest(line).pipe(
        Effect.flatMap(request => sql.unsafe<object>(request.sql, request.params)),
        Effect.matchEffect({
          onFailure: error => print({ refused: error.message }),
          onSuccess: rows => print({ rows }),
        }),
      ),
    ),
  )
})

const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const [filename = ''] = OwnChild.args({ args: yield* stdio.args, entry: databaseReaderEntry })
  const requests = stdio.stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter(line => line !== ''),
  )
  yield* serve(requests).pipe(Effect.provide(SqlitePlatform.open({ filename, readonly: true })))
})

/** Runs this child in the process it is the entry of. Exported, so a bundle re-enters it as `notre __database-reader`. */
export const runDatabaseReader = () => NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))

// A source checkout runs this file (`database-reader.ts`); a bundle loads it as an entry and calls `runDatabaseReader` itself.
if (globalThis.process?.argv[1]?.endsWith('database-reader-main.ts') === true) runDatabaseReader()
