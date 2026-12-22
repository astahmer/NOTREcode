import { Cause, Deferred, type Duration, Effect, FileSystem, Option, Path, Queue, Ref, Result, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner, CommandLine } from 'effect/process'
import { inject } from 'vitest'
import { checkout } from './checkout.ts'
import { stopSupervisorOnClose } from './scratch-supervisor.ts'

declare module 'vitest' {
  interface ProvidedContext {
    /** The run's directory for the one `notre` bundle the served web proofs share (`servedBundle`), from the system project's `apps/web/test/served-bundle-global.ts`. */
    readonly servedBundleRun: string
  }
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
      env: { ...options.env, NOTRECODE_TEST_OWNER_PID: globalThis.process.env['NOTRECODE_TEST_OWNER_PID'] ?? '' },
      extendEnv: false,
      stdin: options.stdin ?? 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    }),
  )
})

class BundleStillBuilding extends Schema.TaggedError<BundleStillBuilding>()('BundleStillBuilding', { directory: Schema.String, hint: Schema.String }) {}

/** The build itself; a failure, a defect or an interruption leaves `failed` so the files waiting on it stop at once. */
const buildInto = (run: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = path.join(run, 'home')
    yield* fs.makeDirectory(home)
    const child = yield* spawnNode({
      args: [path.join((yield* checkout).cli, 'build.ts'), '--no-binaries', '--out-dir', path.join(run, 'bundle')],
      cwd: home,
      env: { HOME: home, NOTRECODE_HOME: home, NOTRECODE_OPEN: '0' },
    })
    yield* child.stdout.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)
    const stderr = yield* child.stderr.pipe(Stream.decodeText, Stream.mkString)
    const code = Number(yield* child.exitCode)
    if (code !== 0) return yield* Effect.die(new Error(`the CLI bundle build exited ${code}: ${stderr}`))
    yield* fs.writeFileString(path.join(run, 'ready'), '')
  }).pipe(
    Effect.scoped,
    Effect.onError(cause =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.writeFileString(path.join(run, 'failed'), Cause.pretty(cause))
      }).pipe(Effect.ignore),
    ),
  )

/**
 * The bundle every served proof of this run serves, built once: `--no-web` would drop the UI, so a passing serve proves the
 * assets rode along. Each file used to build its own copy, and every build embeds the web UI behind the one
 * `apps/web/dist` lock (`apps/cli/web-assets.ts`): two files in parallel queued on it, and a loaded machine ran the second
 * past the lock's minute and failed it. The system project's `globalSetup` (`served-bundle-global.ts`) gives the run one
 * directory outside the checkout; the first file to claim its `build` (`mkdir`) builds there, the others wait for its
 * `ready`, or its `failed` with the build's error. A project without that setup builds into this test's own scratch.
 * Returns the directory that holds `notre.mjs`.
 */
export const servedBundle = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const shared = Option.fromNullishOr(inject('servedBundleRun'))
  const run = path.join(Option.isSome(shared) ? shared.value : yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-served-bundle-' }), 'build')
  const bundle = path.join(run, 'bundle')
  const claimed = yield* fs.makeDirectory(run).pipe(
    Effect.as(true),
    Effect.catchIf(
      error => error.reason._tag === 'AlreadyExists',
      () => Effect.succeed(false),
    ),
  )
  if (claimed) {
    yield* buildInto(run)
    return bundle
  }
  const settled = Effect.gen(function* () {
    if (yield* fs.exists(path.join(run, 'failed')))
      return yield* Effect.die(new Error(`the run's CLI bundle build failed in another test file: ${yield* fs.readFileString(path.join(run, 'failed'))}`))
    if (!(yield* fs.exists(path.join(run, 'ready'))))
      return yield* new BundleStillBuilding({
        directory: run,
        hint: 'Wait for the test file building the CLI bundle to finish, or remove the run folder it left.',
      })
  })
  // Five minutes bounds a build queued behind other web builds on a loaded machine, inside the proofs' seven-minute budget.
  yield* settled.pipe(
    Effect.retry({ while: error => error._tag === 'BundleStillBuilding', schedule: Schedule.spaced('200 millis'), times: 1500 }),
    Effect.catchTag('BundleStillBuilding', error => Effect.die(new Error(`no test file finished building the run's CLI bundle in ${error.directory}`))),
  )

  return bundle
})

/** Whether `pid` still runs: signal 0 checks without delivering anything. */
const alive = (pid: number): boolean => {
  try {
    globalThis.process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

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

/**
 * `notre serve --port 0` from the bundle behind the test owner pipe, with `cat` holding the pipe's other end: Node closes a
 * child's stdin when that child exits, so a pipe written straight to the old server would end with it and take the
 * successor (which inherits it) down too. Here the pipe lives until the test closes the queue `cat` reads, the way a
 * launcher that owns a server and its successor would. Its stderr is kept for a failure message. For the proofs that
 * restart a server under a client (`notre serve --restart`).
 */
export const startOwnedServe = Effect.fn('owned serve start')(function* (options: {
  readonly bundle: string
  readonly home: string
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  /** Flags after `serve --port <port>` (`--hot`). */
  readonly args?: ReadonlyArray<string>
  /** A server started again on the port its predecessor bound keeps the page's origin, and so its browser storage. Default `0`. */
  readonly port?: number
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* stopSupervisorOnClose({ home: options.home, cli: options.bundle })
  const owner = yield* Queue.unbounded<Uint8Array, Cause.Done>()
  const lockFile = path.join(options.home, 'servers', 'serve.lock')
  /** The server this call booted: a stopping server removes its lock before it exits, so the lock alone can miss it. */
  const booted = yield* Ref.make<Option.Option<number>>(Option.none())
  // Closing the pipe ends whichever server holds the home by then (a restart's successor too); the scratch directory
  // goes only once they exited, or their last writes (a compile cache flushed at exit) race the removal.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Queue.end(owner)
      const lock = yield* fs.readFileString(lockFile).pipe(
        Effect.map(Schema.decodeUnknownOption(Lock)),
        Effect.orElseSucceed(() => Option.none()),
      )
      const pids = [...new Set([...Option.toArray(lock).map(each => each.pid), ...Option.toArray(yield* Ref.get(booted))])]
      const exited = (within: Duration.Input) =>
        Effect.sync(() => pids.some(alive)).pipe(
          Effect.repeat({ schedule: Schedule.spaced('100 millis'), while: running => running }),
          Effect.timeoutOption(within),
          Effect.map(Option.isSome),
        )
      if (yield* exited('30 seconds')) return
      // A successor `notre serve --restart` started from a one-shot CLI holds no owner pipe: it serves this test's scratch
      // home, so it is this test's to stop.
      yield* Effect.sync(() => pids.filter(alive).forEach(pid => globalThis.process.kill(pid, 'SIGTERM')))
      yield* exited('15 seconds')
    }),
  )
  const command = Result.getOrThrow(
    CommandLine.join([globalThis.process.execPath, options.bundle, 'serve', '--port', String(options.port ?? 0), ...(options.args ?? [])], { format: 'posix' }),
  )
  const child = yield* ChildProcess.make(`cat | ${command}`, {
    shell: '/bin/sh',
    cwd: options.cwd,
    env: { ...options.env, HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0', NOTRECODE_TEST_OWNER_PIPE: '1' },
    extendEnv: true,
    stdin: { stream: Stream.fromQueue(owner), endOnDone: true },
  })
  const stderr = yield* Ref.make('')
  yield* child.stderr.pipe(
    Stream.decodeText,
    Stream.runForEach(text => Ref.update(stderr, all => all + text)),
    Effect.forkScoped,
  )
  const url = yield* Deferred.make<string>()
  yield* child.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach(line => (line.startsWith('http://') ? Deferred.succeed(url, line).pipe(Effect.asVoid) : Effect.void)),
    Effect.forkScoped,
  )
  const bound = yield* Deferred.await(url).pipe(Effect.timeoutOption('120 seconds'))
  if (Option.isNone(bound)) return yield* Effect.die(new Error(`notre serve printed no address:\n${yield* Ref.get(stderr)}`))
  const lock = Schema.decodeUnknownSync(Lock)(yield* fs.readFileString(path.join(options.home, 'servers', 'serve.lock')))
  yield* Ref.set(booted, Option.some(lock.pid))

  return { url: bound.value, pid: lock.pid, stderr: Ref.get(stderr), closeOwnerPipe: Queue.end(owner) }
})
