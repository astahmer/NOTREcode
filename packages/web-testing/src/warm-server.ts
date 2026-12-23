import { type Cause, Effect, Exit, FileSystem, Option, Path, Queue, Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { stopGroup } from './dev-child.ts'

/**
 * The dev server process this test worker keeps between sessions (`apps/web/src/dev-sessions.ts`): the first session loads
 * the server, every later one only opens a home in it. One session holds a process at a time, so two sessions open together
 * are two processes, as before.
 *
 * A process goes back to the shelf only when its session closed in time, loaded no plugin file
 * and left no process behind; otherwise its whole
 * group is ended, as a dev server of its own is. The shelf dies with the worker: the end of the child's input ends it.
 */
interface WarmServer {
  readonly pid: number
  readonly scope: Scope.Closeable
  readonly requests: Queue.Queue<string, Cause.Done>
  /** What it printed on stdout, one line each; ended when the process is gone. */
  readonly lines: Queue.Queue<string, Cause.Done>
  /** Its last output lines, so a server that dies before READY names its cause in the test's own error. */
  readonly tail: Array<string>
  sessions: number
}

const shelf: Array<WarmServer> = []

const tailLines = 40
/** A process that served this many sessions, or grew past this size, is replaced: nothing it kept may add up. */
const sessionsPerProcess = 40
const residentLimit = 1_200_000_000

const start = Effect.fn('warm dev server start')(function* (options: { readonly entry: string; readonly cwd: string }) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const scope = yield* Scope.make()
  const requests = yield* Queue.unbounded<string, Cause.Done>()
  const lines = yield* Queue.unbounded<string, Cause.Done>()
  const tail: Array<string> = []
  const remember = (text: string) =>
    Effect.sync(() => {
      tail.push(text)
      if (tail.length > tailLines) tail.shift()
    })
  const child = yield* spawner
    .spawn(
      ChildProcess.make(globalThis.process.execPath, [options.entry], {
        cwd: options.cwd,
        extendEnv: true,
        // Its own process group: ending it reaches whatever a session left in it, not just the entry.
        detached: true,
        stdin: { stream: Stream.fromQueue(requests).pipe(Stream.encodeText), endOnDone: true },
      }),
    )
    .pipe(Scope.provide(scope))
  yield* child.stderr.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach(text => remember(`stderr: ${text}`)),
    Effect.ignore,
    Effect.forkIn(scope),
  )
  yield* child.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach(text => Effect.andThen(remember(`stdout: ${text}`), Queue.offer(lines, text))),
    Effect.ignore,
    Effect.andThen(Queue.end(lines)),
    Effect.forkIn(scope),
  )

  return { pid: Number(child.pid), scope, requests, lines, tail, sessions: 0 } satisfies WarmServer
})

/** Ends the process and everything in its group. */
const stop = (server: WarmServer) =>
  Queue.end(server.requests).pipe(Effect.andThen(stopGroup(server.pid)), Effect.andThen(Scope.close(server.scope, Exit.void)))

/** The rest of the next line that starts with `word`, or nothing once the process is gone. */
const answered = (server: WarmServer, word: string): Effect.Effect<Option.Option<string>> =>
  Queue.take(server.lines).pipe(
    Effect.matchEffect({
      onFailure: () => Effect.succeed(Option.none<string>()),
      onSuccess: line => (line.startsWith(`${word} `) ? Effect.succeed(Option.some(line.slice(word.length + 1))) : answered(server, word)),
    }),
  )

/** Whether the process is alone in its group: a session's leftover child must not outlive the session. */
const alone = Effect.fn('warm dev server group read')(function* (pid: number) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const members = yield* spawner.string(ChildProcess.make('pgrep', ['-g', String(pid)])).pipe(Effect.orElseSucceed(() => ''))

  return members.trim() === String(pid)
})

/** Whether the session's home holds a plugin file: its code ran in the process, and may have changed anything global. */
const ranPluginFiles = Effect.fn('warm dev server plugin files read')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return (yield* fs.readDirectory(path.join(home, 'plugins')).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).length > 0
})

const release = Effect.fn('warm dev server release')(function* (server: WarmServer, home: string) {
  yield* Queue.offer(server.requests, `${JSON.stringify({ close: true })}\n`)
  const closed = Option.flatten(yield* answered(server, 'CLOSED').pipe(Effect.timeoutOption('10 seconds')))
  const reusable =
    Option.exists(closed, resident => Number(resident) < residentLimit) &&
    server.sessions < sessionsPerProcess &&
    !(yield* ranPluginFiles(home)) &&
    (yield* alone(server.pid))
  if (reusable) shelf.push(server)
  else yield* stop(server)
})

/**
 * One dev session in a warm process: `args` are the dev entry's own besides the home, `env` this session's whole environment. Answers its
 * READY line's text and the process id; closing the scope closes the session, and its home is no longer in use then.
 */
export const warmSession = Effect.fn('warm dev session')(function* (options: {
  readonly entry: string
  readonly cwd: string
  readonly home: string
  readonly args: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string>>
}) {
  const server = yield* Effect.acquireRelease(
    Effect.suspend(() => Option.match(Option.fromUndefinedOr(shelf.pop()), { onNone: () => start(options), onSome: Effect.succeed })),
    server => release(server, options.home),
  )
  server.sessions += 1
  server.tail.length = 0
  yield* Queue.offer(server.requests, `${JSON.stringify({ open: { args: ['--home', options.home, ...options.args], env: options.env } })}\n`)
  const ready = yield* answered(server, 'READY')
  if (Option.isNone(ready)) return yield* Effect.die(new Error(`the dev server exited before READY; its last output:\n${server.tail.join('\n')}`))

  return { ready: ready.value, pid: server.pid }
})
