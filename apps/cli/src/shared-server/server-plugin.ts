import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { runsHostHeld, runsTakeHeld } from '@notrecode/runtime-contracts/held-runs'
import { agentExternalHandover, runsHandedOver, runsHandover, runsTakeOver } from '@notrecode/runtime-contracts/run-handover'
import {
  type ProjectRuntimeInfo,
  SharedServerRefused,
  serverBind,
  serverDetach,
  serverDrain,
  serverInfo,
  serverOperations,
  serverReload,
  serverSession,
  serverUnload,
} from '@notrecode/runtime-contracts/shared-server'
import { Effect, Option, Ref, Stream, SubscriptionRef } from 'effect'
import type { SessionRegistryShape } from './sessions.ts'

/**
 * The shared server's protocol is a contract (`@notrecode/runtime-contracts/shared-server`), because a terminal that is
 * not this CLI streams and calls it too; this module is the daemon's half, the plugin that serves those operations in
 * this process, and it re-exports the schema its own callers name.
 */
export {
  type ProjectRuntimeInfo,
  ServerInfo,
  SharedServerRefused,
  serverBind,
  serverDetach,
  serverInfo,
  serverSession,
} from '@notrecode/runtime-contracts/shared-server'

/** What the per-project plugin reaches on the daemon it runs in. Plain closures: one daemon owns one of each. */
export interface SharedServerHost {
  readonly pid: number
  readonly build: string
  /** Set once the daemon drains; `server.session` reads it and its stream turns into `Draining`. */
  readonly draining: SubscriptionRef.SubscriptionRef<boolean>
  readonly projects: Effect.Effect<ReadonlyArray<ProjectRuntimeInfo>>
  readonly drain: Effect.Effect<void>
  readonly reload: (options: { readonly project: string; readonly now: boolean }) => Effect.Effect<void, SharedServerRefused>
  readonly unload: (project: string) => Effect.Effect<void, SharedServerRefused>
  /**
   * Runs `end` once a closed terminal's grace passed, without holding its connection's teardown. The daemon owns the
   * wait: it outlives the project's reload, and it ends with the daemon instead of keeping a stopped process alive.
   */
  readonly afterGrace: <R>(end: Effect.Effect<void, never, R>) => Effect.Effect<void, never, R>
}

/** The operations `notre` and the router expose: everything but the internal steps of driving and handing over a run (plan §2.3). */
const internalOperations = new Set([
  'runs.recover',
  'runs.drive',
  'runs.body',
  runsHostHeld.id,
  runsTakeHeld.id,
  runsHandover.id,
  runsHandedOver.id,
  runsTakeOver.id,
  agentExternalHandover.id,
])

/**
 * Ends the runs a closed terminal started. The agent loop owns the operation, and a daemon booted without that plugin has
 * no turn to interrupt: it is called by id, so a kernel that answers `UnknownOperation` is not a failure worth a line.
 */
const interrupt = (kernel: KernelShape, runId: string) =>
  kernel.invokeEncoded('agent.interrupt', { runId }).pipe(
    Effect.catchTag('ResolutionError', error => (error.kind === 'UnknownOperation' ? Effect.void : Effect.fail(error))),
    Effect.catchCause(cause =>
      Effect.logWarning(`shared server: could not interrupt run ${runId} of a closed terminal; stop it with \`notre runs cancel ${runId}\``, cause),
    ),
  )

/** Serves every operation a terminal may call, and never the internal ones, whatever another chunk contributes. */
export const sharedServerExposure = (operation: { readonly id: string }) => !internalOperations.has(operation.id)

export const sharedServerPlugin = (options: { readonly project: string; readonly sessions: SessionRegistryShape; readonly host: SharedServerHost }): Plugin => {
  const { sessions, host } = options
  /** Ends a session: closes it, then interrupts what it started unless it detached. Never blocks the connection's teardown. */
  const endSession = (sessionId: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const runIds = yield* sessions.close(sessionId)
      yield* Effect.forEach(runIds, runId => interrupt(kernel, runId), { concurrency: 4, discard: true })
    })
  const sessionStream = (input: typeof serverSession.input.Type) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const opened = yield* Ref.make(Option.none<string>())

        const attached = Stream.fromEffect(
          Effect.gen(function* () {
            if (SubscriptionRef.getUnsafe(host.draining))
              return yield* new SharedServerRefused({
                message: 'the shared server is draining: it takes no new sessions',
                hint: 'Start a fresh one by running the command again; the draining daemon exits once its last session ends.',
              })
            const session = yield* sessions.open(input)
            yield* Ref.set(opened, Option.some(session.sessionId))

            return { _tag: 'Attached' as const, sessionId: session.sessionId }
          }),
        )
        const draining = SubscriptionRef.changes(host.draining).pipe(
          Stream.filter(draining => draining),
          Stream.map(() => ({ _tag: 'Draining' as const })),
          Stream.take(1),
        )
        return Stream.concat(attached, draining).pipe(
          Stream.ensuring(
            Effect.gen(function* () {
              const sessionId = yield* Ref.get(opened)
              if (Option.isNone(sessionId)) return
              // The terminal may be reconnecting: give it the grace period to call server.detach before its runs stop.
              yield* host.afterGrace(endSession(sessionId.value))
            }),
          ),
        )
      }),
    )
  const refusedProject = (project: string) =>
    new SharedServerRefused({
      message: `the shared server does not host ${project}`,
      hint: 'Attach to it first: connect with ?project=<path>, or run the command from that directory.',
    })
  return definePlugin({
    id: 'shared-server',
    version: '1.0.0',
    operations: [...serverOperations],
    setup: Effect.succeed([
      contribute(serverSession).impl({ name: 'sessions', run: sessionStream }),
      contribute(serverBind).impl({
        name: 'sessions',
        run: input =>
          Effect.gen(function* () {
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
            yield* sessions.detach(input.sessionId)

            return {}
          }),
      }),
      contribute(serverDrain).impl({ name: 'daemon', run: () => Effect.as(host.drain, {}) }),
      contribute(serverReload).impl({
        name: 'daemon',
        run: input =>
          Effect.gen(function* () {
            const now = input.now === true
            const loaded = yield* host.projects
            if (!loaded.some(info => info.project === input.project)) return yield* refusedProject(input.project)
            // Detached: reloading this very project closes the runtime serving this call, so answer before it closes.
            yield* Effect.forkDetach(
              host
                .reload({ project: input.project, now })
                .pipe(Effect.catchCause(cause => Effect.logWarning(`shared server: reload of ${input.project} failed`, cause))),
            )

            return {}
          }),
      }),
      contribute(serverUnload).impl({
        name: 'daemon',
        run: input =>
          Effect.gen(function* () {
            const loaded = yield* host.projects
            if (!loaded.some(info => info.project === input.project)) return yield* refusedProject(input.project)
            yield* Effect.forkDetach(
              host.unload(input.project).pipe(Effect.catchCause(cause => Effect.logWarning(`shared server: unload of ${input.project} failed`, cause))),
            )

            return {}
          }),
      }),
      contribute(serverInfo).impl({
        name: 'daemon',
        run: () =>
          Effect.gen(function* () {
            return {
              pid: host.pid,
              build: host.build,
              sessions: sessions.count(),
              projects: yield* host.projects,
              draining: SubscriptionRef.getUnsafe(host.draining),
            }
          }),
      }),
    ]),
  })
}
