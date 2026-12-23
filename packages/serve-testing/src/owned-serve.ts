import { Lock } from '@notrecode/cli-testing/served'
import { Cause, Deferred, type Duration, Effect, FileSystem, Option, Path, Queue, Ref, Result, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, CommandLine } from 'effect/process'
import { stopSupervisorOnClose } from './scratch-supervisor.ts'

/** Whether `pid` still runs: signal 0 checks without delivering anything. */
const alive = (pid: number): boolean => {
  try {
    globalThis.process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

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
  yield* stopSupervisorOnClose({ home: options.home })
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
