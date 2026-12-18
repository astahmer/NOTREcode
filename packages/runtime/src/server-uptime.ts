import { ServerUptime } from '@notrecode/runtime-contracts/serve-restart'
import { Clock, Effect, FileSystem, Option, Path, Ref, Schema } from 'effect'

const decodeLedger = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerUptime))

/**
 * The uptime ledger at `<home>/servers/uptime.json`. A cold start writes a fresh one; a successor that takes the address
 * over reads its predecessor's and counts one restart, so the uptime spans the takeovers an update runs. An unreadable
 * ledger starts fresh: the counts are a display, never a reason to refuse a boot.
 */
export const startServerUptime = Effect.fn('server uptime start')(function* (options: { readonly home: string; readonly takeover: boolean }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.join(options.home, 'servers')
  const file = path.join(directory, 'uptime.json')
  const now = yield* Clock.currentTimeMillis
  const previous = options.takeover ? yield* fs.readFileString(file).pipe(Effect.flatMap(decodeLedger), Effect.option) : Option.none<ServerUptime>()
  const first: ServerUptime = Option.match(previous, {
    onNone: () => ({ since: now, restarts: 0, reloads: 0 }),
    onSome: ledger => ({ since: ledger.since, restarts: ledger.restarts + 1, reloads: ledger.reloads }),
  })
  const save = (uptime: ServerUptime) =>
    Effect.gen(function* () {
      const pending = `${file}.${String(now)}.tmp`
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
      yield* fs.writeFileString(pending, JSON.stringify(uptime), { mode: 0o600 })
      yield* fs.rename(pending, file)
    }).pipe(Effect.catchCause(cause => Effect.logWarning(`server uptime: ${file} could not be written; check that ${options.home} is writable`, cause)))
  yield* save(first)
  const ledger = yield* Ref.make(first)

  return {
    first,
    reloaded: Ref.updateAndGet(ledger, uptime => ({ since: uptime.since, restarts: uptime.restarts, reloads: uptime.reloads + 1 })).pipe(Effect.tap(save)),
  }
})
