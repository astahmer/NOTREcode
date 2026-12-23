import { Effect, FileSystem, Layer, Option, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import type { FreshDatabaseRequest } from './fresh-database.ts'
import { type Migrated, migrate, type Recording, recordMigrations, startedFromCopy } from './index.ts'

/** The migrations one boot of a plugin set ran, then the database file they make. */
type Template =
  | { readonly _tag: 'Recording' }
  | { readonly _tag: 'Recorded'; readonly recording: Recording }
  | { readonly _tag: 'Ready'; readonly bytes: Uint8Array; readonly calls: ReadonlyArray<Migrated> }
  | { readonly _tag: 'Unusable' }

/**
 * By plugin set. In memory, so nothing outlives the process that built it: a copy never meets another checkout's
 * migrations or another SQLite version, and two test processes never build the same file.
 */
const templates = new Map<string, Template>()

/**
 * Runs the recorded migrations on an empty file and answers its bytes, read once the database is closed: schema, ledger
 * and what the migrations insert. None when a step changes another number of rows than it did in the recorded boot: it
 * read something the boot itself had written, which a copy cannot hold.
 */
const build = Effect.fn('database template build')(function* (request: FreshDatabaseRequest, recorded: Recording) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-database-template-' }), 'template.sqlite')
  const replayed = yield* Effect.gen(function* () {
    const recording = recordMigrations(yield* SqlClient.SqlClient)
    yield* Effect.forEach(recorded.calls, migrate, { discard: true })

    return recording
  }).pipe(Effect.provide(request.open(file)))
  // Sorted: plugins that migrate side by side finish their steps in any order.
  const same = replayed.changes.toSorted().join('\n') === recorded.changes.toSorted().join('\n')

  return same ? Option.some(yield* fs.readFile(file)) : Option.none()
}, Effect.scoped)

/** A recorded boot without what `others` migrated, under their id or a ledger of theirs named after it (`<id>-<part>`). */
const without = (recording: Recording, others: ReadonlyArray<string>): Recording => {
  const kept = (ledger: string) => !others.some(id => ledger === id || ledger.startsWith(`${id}-`))

  return {
    calls: recording.calls.filter(call => kept(call.plugin)),
    changes: recording.changes.filter(change => kept(change.slice(0, change.indexOf(' ')))),
  }
}

const watch = (input: { readonly key: string; readonly others: ReadonlyArray<string>; readonly layer: Layer.Layer<SqlClient.SqlClient, unknown> }) =>
  Layer.tap(input.layer, context =>
    Effect.gen(function* () {
      const recording = recordMigrations(yield* SqlClient.SqlClient.pipe(Effect.provideContext(context)))
      yield* Effect.addFinalizer(() => Effect.sync(() => templates.set(input.key, { _tag: 'Recorded', recording: without(recording, input.others) })))
    }),
  )

/** Puts the copy in place and opens it; `migrate` then refuses a plugin whose migrations are not the ones that made it. */
const openCopy = Effect.fn('database template copy')(function* (request: FreshDatabaseRequest, copy: Extract<Template, { readonly _tag: 'Ready' }>) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFile(request.filename, copy.bytes)

  return Layer.tap(request.open(request.filename), context =>
    Effect.map(SqlClient.SqlClient.pipe(Effect.provideContext(context)), sql => startedFromCopy(sql, copy.calls)),
  )
})

/**
 * Opens a home's database for a test run. The first boot of a plugin set migrates its empty database as an installation
 * does, and its migrations are recorded; from the second boot on, a home with no database yet starts from a copy of one
 * those same migrations made, so its boot finds nothing to apply. A home that already has a database is opened as is.
 *
 * The copy holds what the migrations write and nothing a boot writes afterwards: two homes never share an installation
 * id, a secret or a row. A plugin set whose recorded migrations cannot be replayed keeps migrating every home itself.
 *
 * `others` names the plugins of the set the copy leaves out: sets that differ only in those share it, and each of them
 * applies its own migrations on top.
 */
export const openFromTemplate = (request: FreshDatabaseRequest, others: ReadonlyArray<string> = []) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      // An in-memory database (`:memory:`) has no file to start from.
      if (request.filename.startsWith(':') || (yield* fs.exists(request.filename))) return request.open(request.filename)
      const key = request.plugins
        .filter(id => !others.includes(id))
        .toSorted()
        .join(' ')
      const template = templates.get(key)
      if (template === undefined) {
        templates.set(key, { _tag: 'Recording' })

        return watch({ key, others, layer: request.open(request.filename) })
      }
      if (template._tag === 'Recording' || template._tag === 'Unusable') return request.open(request.filename)
      if (template._tag === 'Ready') return yield* openCopy(request, template)
      templates.set(key, { _tag: 'Recording' })
      const bytes = Option.flatten(yield* build(request, template.recording).pipe(Effect.option))
      const made: Template = Option.isSome(bytes) ? { _tag: 'Ready', bytes: bytes.value, calls: template.recording.calls } : { _tag: 'Unusable' }
      templates.set(key, made)

      return made._tag === 'Ready' ? yield* openCopy(request, made) : request.open(request.filename)
    }),
  )
