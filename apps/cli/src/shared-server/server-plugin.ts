import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { runsHostHeld, runsTakeHeld } from '@notrecode/runtime-contracts/held-runs'
import { agentExternalHandover, runsHandedOver, runsHandover, runsTakeOver } from '@notrecode/runtime-contracts/run-handover'
import {
  type ProjectRuntimeInfo,
  SharedServerRefused,
  serverDrain,
  serverInfo,
  serverOperations,
  serverReload,
  serverUnload,
} from '@notrecode/runtime-contracts/shared-server'
import { Effect, Stream, SubscriptionRef } from 'effect'
import { terminalSessionContributions } from './session-contributions.ts'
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

/** Serves every operation a terminal may call, and never the internal ones, whatever another chunk contributes. */
export const sharedServerExposure = (operation: { readonly id: string }) => !internalOperations.has(operation.id)

export const sharedServerPlugin = (options: { readonly project: string; readonly sessions: SessionRegistryShape; readonly host: SharedServerHost }): Plugin => {
  const { sessions, host } = options
  const admit = () =>
    SubscriptionRef.getUnsafe(host.draining)
      ? new SharedServerRefused({
          message: 'the shared server is draining: it takes no new sessions',
          hint: 'Start a fresh one by running the command again; the draining server exits once its last session ends.',
        })
      : Effect.succeed({})
  const refusedProject = (project: string) =>
    new SharedServerRefused({
      message: `the shared server does not host ${project}`,
      hint: 'Attach to it first: connect with ?project=<path>, or run the command from that folder.',
    })
  return definePlugin({
    id: 'shared-server',
    version: '1.0.0',
    operations: [...serverOperations],
    setup: Effect.succeed([
      ...terminalSessionContributions({
        sessions,
        // A draining daemon still answers the terminals it holds: only a new session is refused.
        admit: session => (session === undefined ? Effect.succeed({}) : admit()),
        draining: SubscriptionRef.changes(host.draining).pipe(Stream.filter(draining => draining)),
        afterGrace: host.afterGrace,
        keepsRuns: Effect.succeed(false),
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
