import { Cause, Deferred, Duration, Effect, Exit, Fiber, FileSystem, Queue, Stream } from 'effect'
import { type Pty, spawnPty } from './pty.ts'

const encoder = new TextEncoder()

export interface TerminalSession {
  readonly command: string
  readonly cwd: string
  /** The niceness this shell runs at (`LaunchPriority`), or null for the supervisor's own. */
  readonly priority: number | null
  readonly env: Readonly<Record<string, string>>
  /** Absolute log path; the terminal's output is appended byte for byte, with no header, so a replay redraws the screen. */
  readonly log: string
  readonly cols: number
  readonly rows: number
  /** The running terminal: the supervisor keeps it to write keys and resize until the session ends. */
  readonly onSpawned: (pty: Pty) => Effect.Effect<void, unknown>
  /** Ends what the shell left in its process group once the session closes (SIGTERM, then SIGKILL). */
  readonly terminate: (pid: number) => Effect.Effect<void, unknown>
  readonly flushMs: number
}

/**
 * Runs one shell on a pseudo-terminal to its exit inside a scope, the terminal counterpart of `runSession`: output goes to
 * the same append-only log `processes.logs` and `processes.follow` read, and closing the scope hangs the terminal up and
 * ends its process group.
 */
export const runTerminalSession = (session: TerminalSession) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const log = yield* fs.open(session.log, { flag: 'a' })
      const output = yield* Queue.unbounded<string, Cause.Done>()
      const exited = yield* Deferred.make<number | null>()
      const pty = yield* Effect.acquireRelease(
        spawnPty({
          command: session.command,
          cwd: session.cwd,
          env: session.env,
          priority: session.priority,
          cols: session.cols,
          rows: session.rows,
        }),
        opened =>
          Effect.gen(function* () {
            yield* Effect.sync(() => opened.hangUp()).pipe(Effect.ignore)
            yield* session.terminate(opened.pid).pipe(Effect.ignore)
          }),
      )
      pty.onData(data => Queue.offerUnsafe(output, data))
      pty.onExit(exit => {
        Deferred.doneUnsafe(exited, Exit.succeed(exit.exitCode))
        Queue.endUnsafe(output)
      })
      const pump = yield* Stream.fromQueue(output)
        .pipe(Stream.runForEach(chunk => log.writeAll(encoder.encode(chunk))))
        .pipe(Effect.forkScoped)
      yield* session.onSpawned(pty)
      const exitCode = yield* Deferred.await(exited)
      yield* Fiber.await(pump).pipe(Effect.timeoutOption(Duration.millis(session.flushMs)))

      return exitCode
    }),
  )
