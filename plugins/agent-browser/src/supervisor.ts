import { Host, OwnEntry } from '@notrecode/host'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Duration, Effect, Exit, Fiber, FileSystem, Option, Path, Queue, Ref, Schema, Scope, Semaphore, Stream } from 'effect'
import { BrowserRefused } from './contracts.ts'
import { type SidecarBody, SidecarReply } from './protocol.ts'

/**
 * One sidecar process per thread, started on the first call that needs it and closed with that thread: the supervisor
 * owns the process, the isolated Chromium profile it was given, the stdin/stdout framing and the answers.
 *
 * The profile is always a directory this installation made — system temp by default — and a configured root that points
 * into a signed-in browser is refused rather than opened. A browser context is not an OS sandbox: network egress, host
 * filesystem access and portal grants are separate problems the plan still owes.
 */

/** The user-data directories of the browsers people sign in to. None of them may become a worker profile. */
const signedInProfiles = [
  '/Library/Application Support/Google/Chrome',
  '/Library/Application Support/Chromium',
  '/Library/Application Support/Microsoft Edge',
  '/Library/Application Support/BraveSoftware',
  '/.config/google-chrome',
  '/.config/chromium',
  '/.config/microsoft-edge',
  '/AppData/Local/Google/Chrome',
  '/AppData/Local/Microsoft/Edge',
]

export interface BrowserSessionInfo {
  readonly threadId: string
  readonly pid: number
  readonly profileDir: string
}

interface BrowserSupervisor {
  /** One request to the thread's sidecar, opening it on first use. Serialized per thread: the page has one actor. */
  readonly call: (input: { readonly threadId: string; readonly body: SidecarBody }) => Effect.Effect<unknown, BrowserRefused>
  readonly session: (threadId: string) => Effect.Effect<BrowserSessionInfo, BrowserRefused>
  /** Whether the thread's sidecar is running, read from the registry: never opens one. */
  readonly isOpen: (threadId: string) => Effect.Effect<boolean>
  readonly close: (threadId: string) => Effect.Effect<void>
  readonly closeAll: Effect.Effect<void>
}

interface Session {
  readonly info: BrowserSessionInfo
  readonly scope: Scope.Closeable
  readonly outbox: Queue.Queue<string>
  readonly lines: Queue.Queue<string>
  /** Fails once the process has ended, with its last words: a call waiting on it is refused then, not at its bound. */
  readonly ended: Effect.Effect<never, BrowserRefused>
  readonly lock: Semaphore.Semaphore
  readonly nextId: Ref.Ref<number>
}

const refused = (message: string, hint: string) => Effect.fail(new BrowserRefused({ message, hint }))

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

const decodeReply = Schema.decodeUnknownOption(Schema.fromJsonString(SidecarReply))

const readHint = 'Take a new snapshot: refs belong to the page as one snapshot saw it.'

export interface BrowserSupervisorOptions {
  readonly profileRoot?: string | undefined
  /**
   * How long one call waits for the sidecar's answer before it is refused: a page stuck on load answers nothing, so
   * the bound is what keeps a tool call from hanging for the turn. A caller that drives slow pages raises it.
   */
  readonly callTimeout?: Duration.Input | undefined
}

/**
 * How this build starts the sidecar, before the profile directory: the source file in a checkout, else the running bundle or
 * binary re-entered by its hidden command. `undefined` when it can do neither.
 */
const sidecarCommand = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const source = yield* path.fromFileUrl(new URL('./sidecar.ts', import.meta.url)).pipe(Effect.option)
  if (Option.isSome(source) && (yield* fs.exists(source.value).pipe(Effect.orElseSucceed(() => false))))
    return [host.execPath, '--no-warnings', source.value] as const

  return OwnEntry.reenter({ execPath: host.execPath, script: yield* OwnEntry.of(host.script), args: ['__browser-sidecar'] })
})

/**
 * The supervisor. It captures the platform services once, so a caller never threads them through: the plugin setup is
 * the only place that provides them.
 */
export const makeBrowserSupervisor = Effect.fn('browser supervisor make')(function* (options: BrowserSupervisorOptions = {}) {
  const callTimeout = Duration.fromInputUnsafe(options.callTimeout ?? '60 seconds')
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const sidecar = yield* sidecarCommand
  const sessions = yield* Ref.make<ReadonlyMap<string, Session>>(new Map())
  const opening = yield* Semaphore.make(1)

  const spawnSession = (threadId: string) =>
    Effect.gen(function* () {
      if (options.profileRoot !== undefined && signedInProfiles.some(entry => options.profileRoot?.includes(entry) === true))
        return yield* refused(
          `the browser profile root "${options.profileRoot}" is a browser people sign in to`,
          'Leave agent-browser.profileRoot unset (the system temp directory is used), or name a directory of its own: a worker browser never borrows your profile.',
        )
      if (sidecar === undefined) return yield* refused('this installation has no browser sidecar to start', 'Run `notre upgrade`, then restart the server.')
      // The profile belongs to the session's own scope from the moment it exists, so a launch that fails or is
      // interrupted before the registry takes the session removes it instead of leaving it for nobody to own.
      const scope = yield* Scope.make()
      const started = yield* Effect.gen(function* () {
        const profileDir = yield* fs
          .makeTempDirectoryScoped(
            options.profileRoot === undefined ? { prefix: 'notrecode-browser-' } : { prefix: 'notrecode-browser-', directory: options.profileRoot },
          )
          .pipe(
            Effect.mapError(
              error =>
                new BrowserRefused({
                  message: `the browser profile directory could not be created: ${describe(error)}`,
                  hint: 'Point agent-browser.profileRoot at a writable directory, or leave it unset to use the system temp directory.',
                }),
            ),
          )
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(sidecar[0], [...sidecar.slice(1), profileDir], {
              extendEnv: true,
              stdin: 'pipe',
              stdout: 'pipe',
              stderr: 'pipe',
              forceKillAfter: '1 second',
            }),
          )
          .pipe(
            Effect.mapError(
              error =>
                new BrowserRefused({
                  message: `the browser sidecar (${sidecar.join(' ')}) could not start: ${describe(error)}`,
                  hint: 'Install the Chromium Playwright uses with `pnpm exec playwright install chromium`, then retry.',
                }),
            ),
          )
        // Read to its end, so a sidecar that writes to stderr never blocks on a full pipe; its last line explains an early exit.
        const lastWords = yield* handle.stderr.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runFold(
            () => '',
            (last, line) => (line.trim() === '' ? last : line.trim().slice(0, 300)),
          ),
          Effect.orElseSucceed(() => ''),
          Effect.forkScoped,
        )
        const ended = Effect.gen(function* () {
          const code = yield* handle.exitCode.pipe(Effect.option)
          const words = yield* Fiber.join(lastWords)

          return yield* refused(
            `the browser sidecar for thread ${threadId} ended${Option.isSome(code) ? ` with code ${code.value}` : ''}${words === '' ? '' : `: ${words}`}`,
            "Close this thread's browser with `browser.close` and navigate again; if it ends again, run `notre upgrade`.",
          )
        })
        const outbox = yield* Queue.unbounded<string>()
        const lines = yield* Queue.unbounded<string>()
        yield* Stream.fromQueue(outbox).pipe(
          Stream.map(line => `${line}\n`),
          Stream.encodeText,
          Stream.run(handle.stdin),
          Effect.ignore,
          Effect.forkScoped,
        )
        yield* handle.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach(line => Queue.offer(lines, line)),
          Effect.ignore,
          Effect.forkScoped,
        )
        // Registered last so it runs first when the scope closes, while the writer fiber can still send `close` and
        // let Chromium shut itself down; a browser that ignores it is killed, and the profile's own finalizer — added
        // before this one, so it runs after — then removes the directory of a process that is gone either way.
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Queue.offer(outbox, JSON.stringify({ id: 0, method: 'close' }))
            yield* Effect.race(handle.exitCode.pipe(Effect.ignore), Effect.sleep('5 seconds'))
            yield* handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore)
          }),
        )

        return {
          info: { threadId, pid: Number(handle.pid), profileDir } satisfies BrowserSessionInfo,
          outbox,
          lines,
          ended,
          lock: yield* Semaphore.make(1),
          nextId: yield* Ref.make(0),
        }
      }).pipe(
        Scope.provide(scope),
        // The rollback stays registered until `get` publishes the session: a launch that fails, dies or is
        // interrupted closes the scope it was building, and with it the profile and the process it started.
        Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)),
      )

      const session: Session = { ...started, scope }
      return session
    })

  const get = (threadId: string) =>
    Effect.gen(function* () {
      const known = (yield* Ref.get(sessions)).get(threadId)
      if (known !== undefined) return known
      return yield* opening.withPermits(1)(
        // The launch is the only part that blocks, so it is the only part an interrupt may cut: it rolls its own
        // scope back, and the registry then takes ownership in the same uninterruptible step. An open that returns is
        // always one a `close` can reach; an open that never returns leaves nothing behind.
        Effect.uninterruptibleMask(restore =>
          Effect.gen(function* () {
            const again = (yield* Ref.get(sessions)).get(threadId)
            if (again !== undefined) return again
            const opened = yield* restore(spawnSession(threadId))
            yield* Ref.update(sessions, map => new Map(map).set(threadId, opened))

            return opened
          }),
        ),
      )
    })

  const close = (threadId: string) =>
    Effect.gen(function* () {
      const known = (yield* Ref.get(sessions)).get(threadId)
      if (known === undefined) return
      yield* Ref.update(sessions, map => {
        const next = new Map(map)
        next.delete(threadId)
        return next
      })
      yield* Scope.close(known.scope, Exit.void)
    })

  /**
   * The answer to request `id`. The wire carries every answer, including the ones a call already gave up on: a reply
   * to an earlier request is dropped here, or each later call would read the previous call's answer and the two would
   * stay one behind for the life of the sidecar.
   */
  const answerTo = (session: Session, id: number): Effect.Effect<SidecarReply, BrowserRefused> =>
    Effect.gen(function* () {
      const reply = decodeReply(yield* Queue.take(session.lines))
      if (Option.isNone(reply))
        return yield* refused(
          'the browser sidecar answered something that is not a reply',
          'Update the agent-browser plugin and restart it: a sidecar from another version talks a different wire.',
        )
      if (reply.value.id !== 0 && reply.value.id < id) return yield* answerTo(session, id)

      return reply.value
    })

  const supervisor: BrowserSupervisor = {
    call: input =>
      Effect.gen(function* () {
        const session = yield* get(input.threadId)
        return yield* session.lock.withPermits(1)(
          Effect.gen(function* () {
            const id = yield* Ref.updateAndGet(session.nextId, current => current + 1)
            yield* Queue.offer(session.outbox, JSON.stringify({ id, ...input.body }))
            const answered = yield* answerTo(session, id).pipe(Effect.raceFirst(session.ended), Effect.timeoutOption(callTimeout))
            if (Option.isNone(answered))
              return yield* refused(
                `the browser for thread ${input.threadId} did not answer within ${Duration.format(callTimeout)}`,
                "Close this thread's browser with `browser.close` and navigate again: a page stuck on load is the usual cause.",
              )
            const reply = answered.value
            if (reply.id !== 0 && reply.id !== id)
              return yield* refused(
                `the browser sidecar answered request ${reply.id} while waiting for ${id}`,
                "Close this thread's browser with `browser.close` and retry: the sidecar lost its place.",
              )
            if (!reply.ok) return yield* refused(reply.error, readHint)

            return reply.value
          }),
        )
      }),
    session: threadId => Effect.map(get(threadId), opened => opened.info),
    isOpen: threadId => Effect.map(Ref.get(sessions), map => map.has(threadId)),
    close,
    closeAll: Effect.gen(function* () {
      const open = [...(yield* Ref.get(sessions)).values()]
      yield* Ref.set(sessions, new Map())
      for (const session of open) yield* Scope.close(session.scope, Exit.void)
    }),
  }
  return supervisor
})
