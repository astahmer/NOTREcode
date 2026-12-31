import { Effect, FileSystem, Option, Path, Schema } from 'effect'

/** The test runs' notes about the hosts they were sent to: `<stateDirectory>/fleet/ssh-use/<host>.json`, read by `fleet.machines`. Here, because the test runner writes them and the Fleet plugin reads them. */
const UseFile = Schema.fromJsonString(Schema.Struct({ host: Schema.String, at: Schema.Number }))
const decodeUse = Schema.decodeUnknownOption(UseFile)
const encodeUse = Schema.encodeSync(UseFile)

const directoryIn = (path: Path.Path, stateDirectory: string) => path.join(stateDirectory, 'fleet', 'ssh-use')

/** Notes that work was just sent to a host. Best effort: a note that cannot be written never fails the run it is about. */
const note = Effect.fn('fleet note ssh use')(function* (input: { readonly stateDirectory: string; readonly host: string; readonly at: number }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // An installation that never had a fleet keeps no notes for one.
  if (!(yield* fs.exists(path.join(input.stateDirectory, 'fleet')).pipe(Effect.orElseSucceed(() => false)))) return
  const file = path.join(directoryIn(path, input.stateDirectory), `${encodeURIComponent(input.host)}.json`)
  // Renamed into place, so the server never reads half a note.
  const staged = `${file}.${process.pid}.tmp`
  yield* fs
    .makeDirectory(path.dirname(file), { recursive: true })
    .pipe(Effect.andThen(fs.writeFileString(staged, encodeUse({ host: input.host, at: input.at }))), Effect.andThen(fs.rename(staged, file)), Effect.ignore)
})

/** Every note, unreadable ones left out. */
const notes = Effect.fn('fleet read ssh use')(function* (stateDirectory: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = directoryIn(path, stateDirectory)
  const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): Array<string> => []))
  const read = yield* Effect.forEach(
    names.filter(name => name.endsWith('.json')),
    name => Effect.option(fs.readFileString(path.join(directory, name))),
    { concurrency: 8 },
  )

  return read.flatMap(text => Option.toArray(Option.flatMap(text, decodeUse)))
})

export const SshUseNotes = { note, notes }
