import { Array, Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { LandingQueueUnavailable } from './contracts.ts'

/**
 * R3b-3: the small whole-file state the consumer keeps beside the queue (`lane<n>`, the local lease book `leases.json`),
 * read and written by name. `makeFileQueueState` is the queue folder itself (`fleet.state: files`, and every test that
 * does not ask for storage). `makeStoredQueueState` keeps each file as a row of `integration_fleet_files` (store.ts
 * migration 012) and writes the file after it as the export, so `landq.sh status`, `landing.queue` and a `landq.sh run`
 * started for rollback read what the server consumer last wrote.
 *
 * Which side is right after a crash or a switch back and forth is decided by `reconcile`, per name, newest writer wins:
 * a file written after its row (a shell consumer ran while the server did not hold the lease) is taken into the table; a
 * row written after its file (the export was cut off) is written out again. Equal texts change nothing.
 */
export interface QueueState {
  /** None when the file or row does not exist. */
  readonly read: (name: string) => Effect.Effect<Option.Option<string>, LandingQueueUnavailable>
  readonly write: (name: string, text: string) => Effect.Effect<void, LandingQueueUnavailable>
  /** Brings the table and the files of `names` into agreement; the names whose file was adopted or rewritten. */
  readonly reconcile: (names: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<Reconciled>, LandingQueueUnavailable>
}

interface Reconciled {
  readonly name: string
  /** `table`: the file was newer and the row took its text; `file`: the row was newer and the file was rewritten. */
  readonly into: 'table' | 'file'
}

const failure = (what: string) => (cause: { readonly message: string }) =>
  new LandingQueueUnavailable({
    message: `the fleet queue state could not ${what}: ${cause.message}`,
    hint: 'Check that the queue folder and the plugin database are writable, then retry; `integration-queue.fleet.state: files` goes back to the files alone.',
  })

export const makeFileQueueState = Effect.fnUntraced(function* (input: { readonly directory: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = (name: string) => path.join(input.directory, name)

  return {
    read: name => fs.readFileString(file(name)).pipe(Effect.option),
    write: (name, text) => fs.writeFileString(file(name), text).pipe(Effect.mapError(failure(`write ${name}`))),
    reconcile: () => Effect.succeed([]),
  } satisfies QueueState
})

const StateRow = Schema.Struct({ name: Schema.String, text: Schema.String, written: Schema.Number })
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(StateRow))

export const makeStoredQueueState = Effect.fnUntraced(function* (input: { readonly directory: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const sql = yield* SqlClient.SqlClient
  const file = (name: string) => path.join(input.directory, name)

  const row = (name: string) =>
    sql`SELECT name, text, written FROM integration_fleet_files WHERE name = ${name}`.pipe(
      Effect.flatMap(found => decodeRows(found)),
      Effect.map(Array.head),
      Effect.mapError(failure(`read ${name}`)),
    )
  const put = (name: string, text: string, written: number) =>
    sql`INSERT INTO integration_fleet_files (name, text, written) VALUES (${name}, ${text}, ${written})
      ON CONFLICT (name) DO UPDATE SET text = excluded.text, written = excluded.written`.pipe(Effect.asVoid, Effect.mapError(failure(`write ${name}`)))
  /** The export: a temporary file renamed over it, so a reader never sees half a lane. */
  const exportFile = (name: string, text: string) =>
    fs.writeFileString(`${file(name)}.tmp`, text).pipe(Effect.andThen(fs.rename(`${file(name)}.tmp`, file(name))), Effect.mapError(failure(`export ${name}`)))

  const write = Effect.fn('fleet queue state write')(function* (name: string, text: string) {
    // The row first: it is the state. The file after it is the export; a crash between the two is what reconcile repairs.
    yield* put(name, text, yield* Clock.currentTimeMillis)
    yield* exportFile(name, text)
  })

  const reconcileOne = Effect.fnUntraced(function* (name: string) {
    const stored = yield* row(name)
    const info = yield* fs.stat(file(name)).pipe(Effect.option)
    const text = Option.isSome(info) ? yield* fs.readFileString(file(name)).pipe(Effect.option) : Option.none<string>()
    if (Option.isNone(stored)) {
      if (Option.isNone(text)) return Option.none<Reconciled>()
      const mtime = Option.flatMap(info, found => found.mtime)
      yield* put(name, text.value, Option.match(mtime, { onNone: () => 0, onSome: date => date.getTime() }))
      return Option.some<Reconciled>({ name, into: 'table' })
    }
    if (Option.contains(text, stored.value.text)) return Option.none<Reconciled>()
    const mtime = Option.flatMap(info, found => found.mtime)
    if (Option.isSome(text) && Option.exists(mtime, date => date.getTime() > stored.value.written)) {
      yield* put(name, text.value, Option.getOrThrow(mtime).getTime())
      return Option.some<Reconciled>({ name, into: 'table' })
    }
    yield* exportFile(name, stored.value.text)

    return Option.some<Reconciled>({ name, into: 'file' })
  })

  return {
    read: name => Effect.map(row(name), found => Option.map(found, value => value.text)),
    write,
    reconcile: names => Effect.map(Effect.forEach(names, reconcileOne), Array.getSomes),
  } satisfies QueueState
})

/**
 * The consumer's lanes over a queue state: `lane<n>` holds `idle`, or `<lander>\t<start>\t<seq:branch …>` while a batch
 * gates there. The shared-files list a second lane is picked against (`lanes.files`) is recomputed every turn, so it is
 * written for the picker only with the files; with storage it is handed over in memory and kept nowhere.
 */
export class LaneBoard {
  static readonly laneName = (lane: number) => `lane${String(lane)}`

  static of(state: QueueState, input: { readonly lanes: number; readonly stored: boolean }) {
    const names = Array.range(1, Math.max(input.lanes, 1)).map(LaneBoard.laneName)
    const read = (lane: number) =>
      state.read(LaneBoard.laneName(lane)).pipe(
        Effect.map(Option.getOrElse(() => '')),
        Effect.orElseSucceed(() => ''),
      )

    return {
      stored: input.stored,
      read,
      write: (lane: number, text: string) =>
        state
          .write(LaneBoard.laneName(lane), text)
          .pipe(Effect.catch(error => Effect.logWarning(`integration queue: lane ${String(lane)} was not written: ${error.message}`))),
      /** Every lane's text in lane order: what `running_branches` reads. */
      texts: Effect.forEach(Array.range(1, Math.max(input.lanes, 1)), read),
      reconcile: state.reconcile(names).pipe(
        Effect.tap(done =>
          Effect.forEach(done, entry => Effect.logInfo(`integration queue: ${entry.name} reconciled into the ${entry.into}`), { discard: true }),
        ),
        Effect.catch(error => Effect.logWarning(`integration queue: the lanes could not be reconciled: ${error.message}`)),
        Effect.asVoid,
      ),
    }
  }
}

export type Lanes = ReturnType<typeof LaneBoard.of>
