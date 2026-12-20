import { SecretBackendFailure, type SecretBackend } from '@notrecode/runtime-contracts/secret-backends'
import { Effect, FileSystem, Option, Path, Redacted, Result, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { run } from './run.ts'

/** `security` answers this when no item matches: the same "not found" the file store gets from a missing key. */
const itemNotFound = 44

/** `/usr/bin/security`: an absolute path, so a PATH entry cannot stand in for the keychain tool. */
const security = '/usr/bin/security'

/** The names index holds aliases only, never values: the keychain has no cheap way to list what it holds. */
const namesDocument = Schema.fromJsonString(Schema.Array(Schema.String))
const namesFile = 'keychain-names.json'

/** The login keychain `security unlock-keychain` names in this store's `next` command. */
const loginKeychain = '~/Library/Keychains/login.keychain-db'

/** The longest command line `security -i` reads, its newline included; it cuts a longer one and stores what is left. */
const maxCommandBytes = 4096

/** What the keychain gives back as it was written: `find-generic-password -w` prints a value with any other byte as hex. */
const printable = /^[\x20-\x7e]*$/

/** One argument of a `security -i` command: in double quotes, where only a backslash and a double quote are special. */
const quoted = (text: string) => `"${text.replace(/["\\]/g, String.raw`\$&`)}"`

/**
 * The write as a `security -i` command, sent on stdin so the value never reaches an argv. The prompt of a bare `-w` is
 * not used: it keeps the first 128 characters of a value and reports success (an OAuth token is longer). A value this
 * store could not give back whole is refused here, before anything is written.
 */
export const addCommand = (input: {
  readonly namespace: string
  readonly alias: string
  readonly value: Redacted.Redacted<string>
}): Result.Result<Redacted.Redacted<string>, string> => {
  const value = Redacted.value(input.value)
  if (!printable.test(value)) return Result.fail('it holds a line break or a character outside printable ASCII')
  const command = `add-generic-password -U -s ${quoted(input.namespace)} -a ${quoted(input.alias)} -l ${quoted(`notrecode ${input.alias}`)} -w ${quoted(value)}`
  // The alias and the namespace may hold any character, so the line is counted in bytes.
  if (new TextEncoder().encode(command).length + 1 > maxCommandBytes) return Result.fail('it is too long (the limit is about 4000 characters)')

  return Result.succeed(Redacted.make(command))
}

export interface KeychainOptions {
  /** The installation home: the names index lives in `<home>/secrets/keychain-names.json`. */
  readonly home: string
  /** The keychain service name: `notrecode` for `~/.notrecode`, `notrecode-<hash>` for any other home. */
  readonly namespace: string
  /** Overrides the names index directory (a test's scratch folder); production uses `<home>/secrets`. */
  readonly directory?: string | undefined
  /** Overrides `/usr/bin/security`, for a test that pins its own binary. */
  readonly binary?: string | undefined
}

/**
 * The macOS keychain through `/usr/bin/security`: the value is written by a command on stdin (`addCommand`; `-w VALUE`
 * as an argument would put it in `ps`), read back with `find-generic-password -w`, and deleted with
 * `delete-generic-password`.
 * Item names are kept in a names-only index beside the file store, because dumping the keychain to list them is noisy.
 * Nothing prompts: this process created the item, so it is on the item's ACL.
 */
export const keychainBackend = Effect.fn('keychain backend')(function* (
  options: KeychainOptions,
): Effect.fn.Return<SecretBackend, never, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // The spawner is captured here, so the operations this backend registers carry no requirement of their own.
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const binary = options.binary ?? security
  const directory = options.directory ?? path.join(options.home, 'secrets')
  const index = path.join(directory, namesFile)
  const next = `Unlock the login keychain: \`security unlock-keychain ${loginKeychain}\`.`
  const fail = (message: string, hint: string = next) => new SecretBackendFailure({ backend: 'keychain', message, hint })
  const command = (args: ReadonlyArray<string>) => run(spawner, binary, { backend: 'keychain', args, next })

  const readNames: Effect.Effect<ReadonlyArray<string>, SecretBackendFailure> = Effect.gen(function* () {
    const present = yield* fs.exists(index).pipe(Effect.mapError(() => fail(`could not check whether ${index} exists`)))
    if (!present) return []
    const info = yield* fs.stat(index).pipe(Effect.mapError(() => fail(`could not inspect ${index}`)))
    if ((info.mode & 0o777) !== 0o600)
      return yield* Effect.fail(
        fail(`${index} is mode ${(info.mode & 0o777).toString(8)}, not 600`, `Run \`chmod 600 ${index}\` and \`chmod 700 ${directory}\`, then retry.`),
      )
    const text = yield* fs.readFileString(index).pipe(Effect.mapError(() => fail(`could not read ${index}`)))
    return yield* Schema.decodeUnknownEffect(namesDocument)(text).pipe(
      Effect.mapError(() => fail(`${index} is not a JSON array of aliases`, `Repair or delete ${index}: it holds the aliases this store wrote, names only.`)),
    )
  })

  const writeNames = (names: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(Effect.mapError(() => fail(`could not create ${directory}`)))
      const temporary = path.join(directory, `${namesFile}.${globalThis.crypto.randomUUID()}.tmp`)
      yield* fs.writeFileString(temporary, `${JSON.stringify(names)}\n`, { mode: 0o600 }).pipe(Effect.mapError(() => fail(`could not write ${temporary}`)))
      yield* fs.rename(temporary, index).pipe(Effect.mapError(() => fail(`could not replace ${index}`)))
    })

  /**
   * Whether the login keychain is unlocked: `show-keychain-info` answers without prompting either way. A store that
   * cannot be asked at all reports `locked` with the unlock command, which is what a probe must answer (never fail).
   */
  const unlocked = command(['show-keychain-info']).pipe(
    Effect.map(answer => answer.exitCode === 0),
    Effect.catchTag('SecretBackendFailure', () => Effect.succeed(false)),
  )
  // The probe cannot require services: whether the binary is there is read once, when this backend is created.
  const installed = yield* fs.exists(binary).pipe(Effect.orElseSucceed(() => true))

  return {
    id: 'keychain',
    label: 'the macOS keychain',
    kind: 'os',
    order: 10,
    platforms: ['darwin'],
    probe: Effect.gen(function* () {
      if (!installed)
        return {
          state: 'missing' as const,
          location: 'the macOS keychain',
          next: `Install the macOS command line tools (\`xcode-select --install\`): they ship ${binary}.`,
        }
      const location = `the macOS keychain (service ${options.namespace})`
      return (yield* unlocked) ? { state: 'ready' as const, location, next: null } : { state: 'locked' as const, location, next }
    }),
    get: alias =>
      Effect.gen(function* () {
        const answer = yield* command(['find-generic-password', '-s', options.namespace, '-a', alias, '-w'])
        if (answer.exitCode === itemNotFound) return Option.none()
        if (answer.exitCode !== 0) return yield* Effect.fail(fail(`could not read ${alias} from the keychain (${binary} exited ${String(answer.exitCode)})`))

        const text = answer.stdout.endsWith('\n') ? answer.stdout.slice(0, -1) : answer.stdout
        return Option.some(Redacted.make(text))
      }),
    names: readNames,
    set: input =>
      Effect.gen(function* () {
        const previous = yield* readNames
        const write = addCommand({ namespace: options.namespace, alias: input.alias, value: input.value })
        if (Result.isFailure(write))
          return yield* Effect.fail(
            fail(
              `the macOS keychain cannot hold ${input.alias}: ${write.failure}`,
              'Keep it in the plain file instead: `notre config set secret-stores.writeTo file`, then store it again.',
            ),
          )
        const answer = yield* run(spawner, binary, { backend: 'keychain', args: ['-i'], stdin: { value: write.success }, next })
        if (answer.exitCode !== 0)
          return yield* Effect.fail(fail(`could not store ${input.alias} in the keychain (${binary} exited ${String(answer.exitCode)})`))
        if (!previous.includes(input.alias)) yield* writeNames([...previous, input.alias])

        return { location: `the macOS keychain (service ${options.namespace})` }
      }),
    remove: alias =>
      Effect.gen(function* () {
        const previous = yield* readNames
        const answer = yield* command(['delete-generic-password', '-s', options.namespace, '-a', alias])
        if (answer.exitCode === itemNotFound) {
          if (previous.includes(alias)) yield* writeNames(previous.filter(name => name !== alias))
          return false
        }
        if (answer.exitCode !== 0) return yield* Effect.fail(fail(`could not delete ${alias} from the keychain (${binary} exited ${String(answer.exitCode)})`))
        yield* writeNames(previous.filter(name => name !== alias))

        return true
      }),
  } satisfies SecretBackend
})
