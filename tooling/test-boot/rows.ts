import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path, Schema } from 'effect'

/** One recorded test file: the operations it reached in the rounds so far. */
export const Row = Schema.fromJsonString(Schema.Struct({ file: Schema.String, operations: Schema.Array(Schema.String) }))

const nameOf = (file: string) => `${file.replaceAll(/[^\w.-]/gu, '_')}.json`

const read = Effect.fn('test boot row')(function* (directory: string, file: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const row = path.join(directory, nameOf(file))
  if (!(yield* fs.exists(row))) return []

  return (yield* Schema.decodeUnknownEffect(Row)(yield* fs.readFileString(row))).operations
})

/** What `file` reached in earlier rounds; read by the worker that boots it. */
export const learnedFrom = (directory: string) => (file: string) => read(directory, file).pipe(Effect.provide(NodeServices.layer), Effect.orDie)

/** Adds what `file` reached in this round. */
export const keep = (options: { readonly directory: string; readonly file: string; readonly reached: Iterable<string> }) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const operations = [...new Set([...(yield* read(options.directory, options.file)), ...options.reached])].toSorted()
      yield* fs.makeDirectory(options.directory, { recursive: true })
      const row = path.join(options.directory, nameOf(options.file))
      // Renamed into place: a worker that ends while it writes leaves the row of the round before, never half of one.
      yield* fs.writeFileString(`${row}.part`, JSON.stringify({ file: options.file, operations }))
      yield* fs.rename(`${row}.part`, row)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
