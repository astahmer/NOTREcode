import { Cause, Effect, FileSystem, Option, Path, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { inject } from 'vitest'
import { checkout } from './checkout.ts'

declare module 'vitest' {
  interface ProvidedContext {
    /** The run's directory for the one `notre` bundle the served web proofs share (`servedBundle`), from the system project's `apps/web/test/served-bundle-global.ts`. */
    readonly servedBundleRun: string
  }
}

/** The run's shared V8 compile cache (`tooling/vitest/compile-cache.ts`), for a child whose environment is built from nothing. */
const sharedCompileCache = (): Readonly<Record<string, string>> => {
  const directory = globalThis.process.env['NODE_COMPILE_CACHE']
  return directory === undefined ? {} : { NODE_COMPILE_CACHE: directory }
}

/** `node <args>` as a child with piped outputs: the served proofs start a bundle, a launcher or a build through it. */
export const spawnNode = Effect.fn('served child spawn')(function* (options: {
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  /** A private stdin pipe the caller keeps the writer of, or `ignore` for the ordinary closed stdin. */
  readonly stdin?: 'ignore' | { readonly stream: Stream.Stream<Uint8Array>; readonly endOnDone?: boolean }
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* spawner.spawn(
    ChildProcess.make(globalThis.process.execPath, options.args, {
      cwd: options.cwd,
      env: { ...sharedCompileCache(), ...options.env, NOTRECODE_TEST_OWNER_PID: globalThis.process.env['NOTRECODE_TEST_OWNER_PID'] ?? '' },
      extendEnv: false,
      stdin: options.stdin ?? 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    }),
  )
})

class RunShareStillMaking extends Schema.TaggedError<RunShareStillMaking>()('RunShareStillMaking', { directory: Schema.String, hint: Schema.String }) {}

/** Makes a share in its claimed directory and leaves the answer the waiting files read: `ready`, or `failed` with the error. */
const makeShare = Effect.fn('run share make')(function* <E, R>(options: {
  readonly directory: string
  readonly make: (directory: string) => Effect.Effect<string, E, R>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const ready = path.join(options.directory, 'ready')
  // A failure, a defect or an interruption leaves `failed`, so the files waiting on it stop at once.
  const made = yield* options
    .make(options.directory)
    .pipe(Effect.onError(cause => fs.writeFileString(path.join(options.directory, 'failed'), Cause.pretty(cause)).pipe(Effect.ignore)))
  // Renamed into place: a waiter never reads half an answer.
  yield* fs.writeFileString(`${ready}.part`, made)
  yield* fs.rename(`${ready}.part`, ready)

  return made
})

/**
 * One thing the whole test run makes once: the first file to claim `<run>/<name>` (`mkdir`) makes it there, the others
 * wait for its `ready`, or its `failed` with the maker's error. The system project's `globalSetup`
 * (`served-bundle-global.ts`) gives the run its directory, outside the checkout; a project without that setup makes the
 * thing into this test's own scratch. `make` gets the claimed directory and answers a string (a path) every file reads.
 */
export const sharedByRun = Effect.fn('run share')(function* <E, R>(options: {
  readonly name: string
  readonly make: (directory: string) => Effect.Effect<string, E, R>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const shared = Option.fromNullishOr(inject('servedBundleRun'))
  const run = path.join(Option.isSome(shared) ? shared.value : yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-served-bundle-' }), options.name)
  const ready = path.join(run, 'ready')
  const failed = path.join(run, 'failed')
  const claimed = yield* fs.makeDirectory(run).pipe(
    Effect.as(true),
    Effect.catchIf(
      error => error.reason._tag === 'AlreadyExists',
      () => Effect.succeed(false),
    ),
  )
  if (claimed) return yield* makeShare({ directory: run, make: options.make })
  const settled = Effect.gen(function* () {
    if (yield* fs.exists(failed))
      return yield* Effect.die(new Error(`the run's shared ${options.name} failed in another test file: ${yield* fs.readFileString(failed)}`))
    if (yield* fs.exists(ready)) return yield* fs.readFileString(ready)
    return yield* new RunShareStillMaking({
      directory: run,
      hint: `Wait for the test file making the shared ${options.name} to finish, or remove the run folder it left.`,
    })
  })
  // Five minutes bounds a build queued behind other web builds on a loaded machine, inside the proofs' seven-minute budget.
  return yield* settled.pipe(
    Effect.retry({ while: error => error._tag === 'RunShareStillMaking', schedule: Schedule.spaced('200 millis'), times: 1500 }),
    Effect.catchTag('RunShareStillMaking', error => Effect.die(new Error(`no test file finished making the run's ${options.name} in ${error.directory}`))),
  )
})

/**
 * Where a test builds the web UI its bundle embeds (`--web-dir`), kept from run to run so an unchanged UI is not built
 * again. Never `apps/web/dist`: a gate runs these proofs beside tests that list the checkout, and new files under those
 * cost their passes (22 of 71 guards in one gate, 2026-12-25). No listing counts `.runtime`.
 */
export const testWebDirectory = Effect.gen(function* () {
  return (yield* Path.Path).join((yield* checkout).root, 'apps', 'web', '.runtime', 'dist')
})

/** The bundle build itself, into the run's claimed directory. */
const buildInto = (run: string, flags: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = path.join(run, 'home')
    const bundle = path.join(run, 'bundle')
    yield* fs.makeDirectory(home)
    const child = yield* spawnNode({
      args: [path.join((yield* checkout).cli, 'build.ts'), '--no-binaries', ...flags, '--web-dir', yield* testWebDirectory, '--out-dir', bundle],
      cwd: home,
      env: { HOME: home, NOTRECODE_HOME: home, NOTRECODE_OPEN: '0' },
    })
    const [stdout, stderr] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr))], {
      concurrency: 2,
    })
    const code = Number(yield* child.exitCode)
    if (code !== 0) return yield* Effect.die(new Error(`the CLI bundle build exited ${code}: ${`${stdout.slice(-3_000)}\n${stderr}`.trim()}`))

    return bundle
  }).pipe(Effect.scoped)

/**
 * The bundle every served proof of this run serves, built once (`sharedByRun`): `--no-web` would drop the UI, so a passing
 * serve proves the assets rode along. Each file used to build its own copy, and every build embeds the web UI behind the
 * one web build lock (`apps/cli/web-assets.ts`): two files in parallel queued on it, and a loaded machine ran the
 * second past the lock's minute and failed it. Answers the directory that holds `notre.mjs`.
 */
export const servedBundle = sharedByRun({ name: 'build', make: run => buildInto(run, []) })

const cliShare = { name: 'build-no-web', make: (run: string) => buildInto(run, ['--no-web']) }

/**
 * The run's `--no-web` bundle, built once in seconds, for a proof that reads no web page. The directory is shared, so a
 * caller that writes beside the bundle, or needs it at a given place, takes a copy (`bundleCopy`).
 */
export const cliBundle = sharedByRun(cliShare)

/**
 * Makes `cliBundle` in the run's directory before the first test, for the `globalSetup` of a run whose files start it: a
 * test case then times its own claim, not the build every file shares. A build that fails leaves its error for those files.
 */
export const makeCliBundle = Effect.fn('cli bundle before the run')(function* (run: string) {
  const fs = yield* FileSystem.FileSystem
  const directory = (yield* Path.Path).join(run, cliShare.name)
  yield* fs.makeDirectory(directory)

  return yield* makeShare({ directory, make: cliShare.make })
})

/**
 * The `notre.mjs` of the run's `cliBundle`, for a test that starts `notre` as a child and makes no claim about the start
 * from source: every start of the source entry loads its modules one by one, about three times the CPU of the built one.
 */
export const builtCli = Effect.gen(function* () {
  return (yield* Path.Path).join(yield* cliBundle, 'notre.mjs')
})

/** `bundle` copied into a directory of this test's own, removed with it: `<parent>/<random>/dist`, and a home beside it. */
export const bundleCopy = Effect.fn('bundle copy')(function* (options: { readonly bundle: string; readonly parent: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(options.parent, { recursive: true })
  const scratch = yield* fs.makeTempDirectoryScoped({ directory: options.parent, prefix: 'notrecode-bundle-copy-' })
  const dist = path.join(scratch, 'dist')
  const home = path.join(scratch, 'home')
  yield* fs.copy(options.bundle, dist)
  yield* fs.makeDirectory(home)

  return { dist, home }
})

/** `<home>/servers/serve.lock`: the pid of the one `notre serve` a home runs. */
export const Lock = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int }))

/**
 * `notre <args>` from the bundle against the scratch home; its exit code and both outputs. `env` reaches what it starts: the
 * successor a `notre serve --restart` starts runs with this command's environment.
 */
export const runNotre = Effect.fn('notre run')(function* (options: {
  readonly bundle: string
  readonly home: string
  readonly cwd: string
  readonly args: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
}) {
  const child = yield* ChildProcess.make(globalThis.process.execPath, [options.bundle, ...options.args], {
    cwd: options.cwd,
    env: { ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0', NOTRECODE_SHARED_SERVER: 'off' },
    extendEnv: true,
    stdin: 'ignore',
  })
  const [stdout, stderr, code] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
    { concurrency: 'unbounded' },
  )

  return { code: Number(code), stdout, stderr }
})
