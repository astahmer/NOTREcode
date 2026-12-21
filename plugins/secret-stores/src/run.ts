import { boundedOutput } from '@notrecode/kernel/bounded-output'
import { SecretBackendFailure } from '@notrecode/runtime-contracts/secret-backends'
import { Config, Duration, Effect, FileSystem, Option, Path, Redacted, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/** The most output one backend command may produce: a value, a list of names, a one-line error. Never a whole dump. */
const maxOutputBytes = 64 * 1024

/** What a chatty store or vault still says: the end of its answer, behind the count of what did not fit. */
const output = boundedOutput({ maxBytes: maxOutputBytes })

const defaultTimeout = Duration.seconds(10)

/** What to write on stdin, still redacted here: the stream builds the text only when the child is spawned. */
interface RunInput {
  readonly value: Redacted.Redacted<string>
  /** Whether the write ends in a newline (`security` reads lines; `secret-tool store` takes the raw stream). */
  readonly newline?: boolean | undefined
}

export interface RunOptions {
  /** The backend the failure names (`keychain`, `secret-service`). */
  readonly backend: string
  readonly args: ReadonlyArray<string>
  /** The value reaches the child here and nowhere else: never in `args`, never in a span. */
  readonly stdin?: RunInput | undefined
  /**
   * The environment the child sees, when the caller must replace it: a vault's session (`BW_SESSION`,
   * `OP_SERVICE_ACCOUNT_TOKEN`) is only there. Unset means the process's own environment, as an OS store expects.
   */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  /** The one command that makes this store usable, named when the binary cannot be started or hangs. */
  readonly next: string
  /** How long the command may run before it counts as hung. Default: ten seconds. */
  readonly timeout?: Duration.Input | undefined
}

export interface RunResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
}

/**
 * Where a backend binary is, when it is on `PATH`: each directory is checked, in order, for the name (and `.exe` on
 * Windows). The probe never starts the program to find it, and a `PATH` that cannot be read means "not found here".
 */
export const findOnPath = Effect.fn('on path find')(function* (
  services: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path },
  options: {
    readonly binary: string
    readonly searchPath: string
    /** `darwin`, `linux` or `win32`: only a Windows host looks for the `.exe` name and splits `PATH` on `;`. */
    readonly platform?: string | undefined
  },
): Effect.fn.Return<Option.Option<string>, never> {
  const windows = options.platform === 'win32'
  const names = windows ? [`${options.binary}.exe`, options.binary] : [options.binary]
  const directories = options.searchPath.split(windows ? ';' : ':').filter(directory => directory.length > 0)
  const candidates = directories.flatMap(directory => names.map(name => services.path.join(directory, name)))
  // Bounded and unordered: a PATH with a hundred entries still costs one stat per entry, and only existence is read.
  const present = yield* Effect.forEach(candidates, candidate => services.fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)), {
    concurrency: 'unbounded',
  })

  const candidate = candidates[present.findIndex(each => each)]
  return candidate === undefined ? Option.none() : Option.some(candidate)
})

/** How a backend command is named and found. `onPath` only checks presence, never whether a value may be read. */
export class BackendBinaries {
  /**
   * The command a bare name (the default `secret-tool`, `security`) resolves to: its absolute path, or the name when no
   * directory on `PATH` holds it (the start then fails, as a PATH lookup would). `ChildProcess.make` searches `PATH` for
   * a bare name itself, on the real environment rather than through the `ConfigProvider`, so a caller that pins `PATH`
   * (a test, a supervisor with its own environment) is only honoured when the binary is named by path. A name the caller
   * already made absolute (`/usr/bin/security`, a fixture next to its test) comes back unchanged.
   */
  static readonly resolve = (binary: string): Effect.Effect<string, never, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      if (binary.includes('/')) return binary
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      // A PATH that cannot be read means "not found here": a probe may not fail, and `missing` names the install step.
      const searchPath = yield* Config.option(Config.String('PATH')).pipe(Effect.catchTag('ConfigError', () => Effect.succeed(Option.none<string>())))
      const found = yield* findOnPath({ fs, path }, { binary, searchPath: Option.getOrElse(searchPath, () => '') })

      return Option.getOrElse(found, () => binary)
    })

  /** Whether a command is on `PATH`: a bare name nothing holds is not. */
  static readonly onPath = (binary: string): Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path> =>
    Effect.map(BackendBinaries.resolve(binary), resolved => resolved.includes('/'))
}

/** Bounded text from one stream; `boundedOutput` counts bytes and names what did not fit, unlike a character slice. */
const collect = output.capture

/**
 * Runs one store's or vault's command by its absolute path (or a PATH name such as `secret-tool`), with the value only
 * on stdin: bounded output, a ten second bound, and a failure that names the command that would fix the store. A
 * non-zero exit is the caller's answer (44 is "not found" to `/usr/bin/security`, 1 to `secret-tool`), not a failure of
 * this function. Both secret plugins run their binaries here; the only difference between them is what they put in.
 */
export const run = (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  binary: string,
  options: RunOptions,
): Effect.Effect<RunResult, SecretBackendFailure> =>
  Effect.suspend(() => {
    const timeout = Duration.fromInputUnsafe(options.timeout ?? defaultTimeout)
    return runFor(spawner, binary, options).pipe(
      Effect.timeoutOption(timeout),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new SecretBackendFailure({
                backend: options.backend,
                message: `${binary} did not answer within ${Duration.format(timeout)}`,
                hint: options.next,
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    )
  }).pipe(Effect.withSpan('secret backend run', { attributes: { backend: options.backend, 'args.count': options.args.length } }))

const runFor = (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  binary: string,
  options: RunOptions,
): Effect.Effect<RunResult, SecretBackendFailure> =>
  Effect.gen(function* () {
    const fail = (message: string) => new SecretBackendFailure({ backend: options.backend, message, hint: options.next })
    const encoder = new TextEncoder()
    const stdin =
      options.stdin === undefined
        ? ('ignore' as const)
        : {
            // `Stream.suspend`: the plain text exists only while the child reads, and never in this process's argv.
            stream: Stream.suspend(() => {
              const text = Redacted.value(options.stdin!.value)
              return Stream.succeed(encoder.encode(options.stdin!.newline === false ? text : `${text}\n`))
            }),
          }
    // A caller that names an environment owns it whole: a vault's session token is the only thing its CLIs read. A
    // store leaves it out and inherits this process's, which is what the PATH its binary was resolved from expects.
    const spawnOptions: ChildProcess.CommandOptions = { stdin, stdout: 'pipe', stderr: 'pipe', forceKillAfter: '1 second' }
    const spawn: ChildProcess.CommandOptions = options.env === undefined ? spawnOptions : { ...spawnOptions, env: options.env }
    const handle = yield* spawner.spawn(ChildProcess.make(binary, [...options.args], spawn)).pipe(Effect.mapError(() => fail(`could not start ${binary}`)))
    const [stdout, stderr, exitCode] = yield* Effect.all([collect(handle.stdout), collect(handle.stderr), handle.exitCode], { concurrency: 'unbounded' }).pipe(
      Effect.mapError(() => fail(`${binary} could not be read`)),
    )

    return { exitCode: Number(exitCode), stdout, stderr }
  }).pipe(
    // The child's handle lives in its own scope, closed here: a backend operation carries no requirement of its own.
    Effect.scoped,
  )
