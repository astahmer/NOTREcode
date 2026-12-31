import { SecretBackendFailure, type SecretBackend } from '@notrecode/runtime-contracts/secret-backends'
import { Effect, FileSystem, Option, Path, Redacted, Schema } from 'effect'

/** A JSON object of `alias: value`. Decoded once, through its source of truth, never by hand. */
const StoreDocument = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))

const document = 'store.json'

export interface FileBackendOptions {
  /** The installation home: the store lives in `<home>/secrets/store.json`. */
  readonly home: string
  /** Overrides the directory (a test's scratch folder); production uses `<home>/secrets`. */
  readonly directory?: string
}

/**
 * The plain-file store: `<home>/secrets/store.json`, mode 0600 inside a 0700 directory, written to a temporary file and
 * renamed so a reader never sees half a document. It refuses to read a file anyone else can read: the failure says
 * `chmod 600 <path>`, and it never silently loosens or tightens the mode itself. The backend everyone has, so a key can
 * be stored before a keyring is available; `doctor` says when it is what stores keys.
 */
export const fileBackend = Effect.fn('file backend')(function* (
  options: FileBackendOptions,
): Effect.fn.Return<SecretBackend, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = options.directory ?? path.join(options.home, 'secrets')
  const file = path.join(directory, document)
  const fail = (message: string, hint: string) => new SecretBackendFailure({ backend: 'file', message, hint })

  const read = Effect.gen(function* () {
    const present = yield* fs
      .exists(file)
      .pipe(Effect.mapError(() => fail(`could not check whether ${file} exists`, `Check that ${directory} is readable, then retry.`)))
    if (!present) return {}
    const info = yield* fs.stat(file).pipe(Effect.mapError(() => fail(`could not inspect ${file}`, `Check that ${directory} is readable, then retry.`)))
    const mode = info.mode & 0o777
    if (mode !== 0o600)
      return yield* Effect.fail(
        fail(
          `${file} is mode ${mode.toString(8)}, not 600: anyone who can read it can read every stored secret`,
          `Run \`chmod 600 ${file}\` (and \`chmod 700 ${directory}\`), then retry.`,
        ),
      )
    const text = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError(() => fail(`could not read ${file}`, `Check that ${file} is readable by this user, then retry.`)))
    return yield* Schema.decodeUnknownEffect(StoreDocument)(text).pipe(
      Effect.mapError(
        () =>
          new SecretBackendFailure({
            backend: 'file',
            message: `${file} is not a JSON object of aliases`,
            hint: `Repair or delete ${file}: it holds one \`"ALIAS": "value"\` entry per line.`,
          }),
      ),
    )
  })

  const write = (values: Record<string, string>) =>
    Effect.gen(function* () {
      yield* fs
        .makeDirectory(directory, { recursive: true, mode: 0o700 })
        .pipe(Effect.mapError(() => fail(`could not create ${directory}`, `Check that ${options.home} is writable, then retry.`)))
      yield* fs
        .chmod(directory, 0o700)
        .pipe(
          Effect.catchTag('PlatformError', () => Effect.fail(fail(`could not restrict ${directory} to 700`, `Run \`chmod 700 ${directory}\`, then retry.`))),
        )
      // A unique temporary file in the same directory, then a rename: a reader gets the old document or the new one.
      const temporary = path.join(directory, `${document}.${globalThis.crypto.randomUUID()}.tmp`)
      const text = `${JSON.stringify(values, null, 2)}\n`
      yield* fs
        .writeFileString(temporary, text, { mode: 0o600 })
        .pipe(Effect.mapError(() => fail(`could not write ${temporary}`, `Check that ${directory} is writable, then retry.`)))
      yield* fs.rename(temporary, file).pipe(Effect.mapError(() => fail(`could not replace ${file}`, `Check that ${directory} is writable, then retry.`)))
    })

  return {
    id: 'file',
    label: 'a plain file',
    kind: 'file',
    order: 90,
    platforms: ['darwin', 'linux', 'win32'],
    probe: Effect.succeed({ state: 'ready' as const, location: `${file} (plain text, 0600)`, next: null }),
    get: alias => Effect.map(read, values => Option.map(Option.fromNullishOr(values[alias]), value => Redacted.make(value))),
    names: Effect.map(read, values => Object.keys(values)),
    set: input =>
      Effect.gen(function* () {
        const value = Redacted.value(input.value)
        if (value.includes('\n'))
          return yield* Effect.fail(
            fail('a value with a line break is not stored', 'Store a single-line secret: a multi-line value is refused here and never put on a command line.'),
          )
        const values = yield* read
        yield* write({ ...values, [input.alias]: value })

        return { location: `${file} (plain text, 0600)` }
      }),
    remove: alias =>
      Effect.gen(function* () {
        const values = yield* read
        if (values[alias] === undefined) return false
        const { [alias]: _removed, ...rest } = values
        yield* write(rest)

        return true
      }),
  }
})
