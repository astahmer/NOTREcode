import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { SharedServerRefused, serverBind, serverDetach, serverSession } from '@notrecode/runtime-contracts/shared-server'
import { Effect, Option, Ref, Stream } from 'effect'
import type { SessionRegistryShape } from './sessions.ts'

/** What differs between the two servers a terminal can attach to: the daemon, and the live `notre serve`. */
export interface TerminalSessionsHost {
  readonly sessions: SessionRegistryShape
  /** Refuses a call before it reads or changes a session. `session` is the input of `server.session`, absent for the other two. */
  readonly admit: (session?: typeof serverSession.input.Type) => Effect.Effect<{ readonly owner?: string }, SharedServerRefused>
  /** Emits once the server stops taking sessions; an attached terminal then sees `Draining`. */
  readonly draining: Stream.Stream<unknown>
  /**
   * Runs `end` once a closed terminal's grace passed, without holding its connection's teardown. The server owns the
   * wait: it outlives a reload, and it ends with the server instead of keeping a stopped process alive.
   */
  readonly afterGrace: (end: Effect.Effect<void>) => Effect.Effect<void>
  /** Whether a closed terminal's runs keep going: a server handing over drops every connection, and no person closed anything. */
  readonly keepsRuns: Effect.Effect<boolean>
}

/** How long a closed terminal has to call `server.detach` before its runs stop; the variable is for tests. */
export const sessionGraceMs = (env: Readonly<Record<string, string | undefined>>): number => {
  const parsed = Number.parseInt(env['NOTRECODE_SHARED_SERVER_GRACE_MS'] ?? '', 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 10_000
}

/**
 * Ends the runs a closed terminal started. The agent loop owns the operation, and a server booted without that plugin has
 * no turn to interrupt: it is called by id, so a kernel that answers `UnknownOperation` is not a failure worth a line.
 */
const interrupt = (kernel: KernelShape, runId: string) =>
  kernel.invokeEncoded('agent.interrupt', { runId }).pipe(
    Effect.catchTag('ResolutionError', error => (error.kind === 'UnknownOperation' ? Effect.void : Effect.fail(error))),
    Effect.catchCause(cause =>
      Effect.logWarning(`terminal session: could not interrupt run ${runId} of a closed terminal; stop it with \`notre runs stop ${runId}\``, cause),
    ),
  )

/** `server.session`, `server.bind` and `server.detach`, as every server a terminal attaches to serves them. */
export const terminalSessionContributions = (host: TerminalSessionsHost) => {
  const { sessions } = host
  /** Closes a session, then interrupts what it started unless it detached or the server is handing over. */
  const endSession = (options: { readonly kernel: KernelShape; readonly sessionId: string; readonly kept: boolean }) =>
    Effect.gen(function* () {
      const runIds = yield* sessions.close(options.sessionId)
      if (options.kept || (yield* host.keepsRuns)) return
      yield* Effect.forEach(runIds, runId => interrupt(options.kernel, runId), { concurrency: 4, discard: true })
    })
  const sessionStream = (input: typeof serverSession.input.Type) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Read while the stream starts: a dropped connection's finalizer can run without the services the stream was given.
        const kernel = yield* Kernel
        const opened = yield* Ref.make(Option.none<string>())

        const attached = Stream.fromEffect(
          Effect.gen(function* () {
            const admitted = yield* host.admit(input)
            const session = yield* sessions.open({ ...input, ...admitted })
            yield* Ref.set(opened, Option.some(session.sessionId))

            return { _tag: 'Attached' as const, sessionId: session.sessionId }
          }),
        )
        const draining = host.draining.pipe(
          Stream.take(1),
          Stream.map(() => ({ _tag: 'Draining' as const })),
        )
        return Stream.concat(attached, draining).pipe(
          Stream.ensuring(
            Effect.gen(function* () {
              const sessionId = yield* Ref.get(opened)
              if (Option.isNone(sessionId)) return
              // Read now too: a server that takes its port back within the grace dropped this connection all the same.
              const kept = yield* host.keepsRuns
              // The terminal may be reconnecting: give it the grace period to call server.detach before its runs stop.
              yield* host.afterGrace(endSession({ kernel, sessionId: sessionId.value, kept }))
            }),
          ),
        )
      }),
    )
  return [
    contribute(serverSession).impl({ name: 'sessions', run: sessionStream }),
    contribute(serverBind).impl({
      name: 'sessions',
      run: input =>
        Effect.gen(function* () {
          yield* host.admit()
          if (Option.isNone(sessions.get(input.sessionId)))
            return yield* new SharedServerRefused({
              message: `no open session ${input.sessionId}`,
              hint: 'Reopen the terminal: a session ends with its connection.',
            })
          yield* sessions.bind({ sessionId: input.sessionId, thread: input.thread, runId: input.runId })

          return {}
        }),
    }),
    contribute(serverDetach).impl({
      name: 'sessions',
      run: input =>
        Effect.gen(function* () {
          yield* host.admit()
          yield* sessions.detach(input.sessionId)

          return {}
        }),
    }),
  ] as const
}
