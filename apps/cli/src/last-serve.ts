import { Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'

/**
 * How this home's last `notre serve` was started, at `<home>/servers/last-serve.json`. The address record and the lock go
 * when a server stops; this one stays, so the guard on a Mac (`./serve-guard.ts`) can start the same server again after a
 * crash, and can tell a crash from a stop somebody asked for. It holds no secret.
 */
export const LastServe = Schema.Struct({
  schema: Schema.Literal(1),
  /** The command line of the program that served, quoted for a shell, up to its subcommand. */
  program: Schema.String,
  /** The directory it served from. */
  project: Schema.String,
  /** The `--host` a person gave; absent when it bound what the config names. */
  host: Schema.optionalKey(Schema.String),
  port: Schema.Int,
  profile: Schema.optionalKey(Schema.String),
  pinned: Schema.Boolean,
  safe: Schema.Boolean,
  /** Somebody stopped it on purpose. The next server that serves writes the file again, without this. */
  stopped: Schema.optionalKey(Schema.Struct({ at: Schema.Number, by: Schema.String })),
})
export type LastServe = typeof LastServe.Type

const document = Schema.fromJsonString(LastServe)

const fileOf = Effect.fn('last serve file')(function* (home: string) {
  const path = yield* Path.Path

  return path.join(home, 'servers', 'last-serve.json')
})

const read = Effect.fn('last serve read')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(yield* fileOf(home)).pipe(Effect.option)

  return Option.flatMap(text, body => Schema.decodeUnknownOption(document)(body))
})

const write = Effect.fn('last serve write')(function* (home: string, last: LastServe) {
  const fs = yield* FileSystem.FileSystem
  const file = yield* fileOf(home)
  yield* fs.writeFileString(`${file}.tmp`, Schema.encodeSync(document)(last), { mode: 0o600 })
  yield* fs.rename(`${file}.tmp`, file)
})

/** Notes that somebody stopped the server on purpose. Nothing to note where no server recorded how it was started. */
const markStopped = Effect.fn('last serve stopped')(function* (input: { readonly home: string; readonly by: string }) {
  const last = yield* read(input.home)
  if (Option.isNone(last)) return
  yield* write(input.home, { ...last.value, stopped: { at: yield* Clock.currentTimeMillis, by: input.by } })
})

export const lastServe = { fileOf, read, write, markStopped } as const
