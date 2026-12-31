import { Host } from '@notrecode/host'
import { Config, Context, Duration, Effect, Fiber, Option, Ref } from 'effect'

/**
 * Whether the command running here owns its process: the `notre` binary a service manager stops does, and so does a
 * test's spawned child, while an in-process host (a unit test driving the CLI through `runCliIn`, a worker thread) only
 * hosts the command and outlives it. The post-teardown force may only end a process it owns: a clean teardown in a
 * hosted process would otherwise SIGKILL the host it runs in. Absent means owned.
 */
export class ProcessOwnership extends Context.Service<ProcessOwnership, { readonly owned: boolean }>()('notrecode/cli/ProcessOwnership') {}

/** The runtime's names for the resources a server opens, in words; any other keeps the runtime's name. */
const resourceWords = new Map([
  ['Timeout', 'timers'],
  ['TCPSocketWrap', 'sockets'],
  ['TCPServerWrap', 'listening sockets'],
  ['PipeWrap', 'pipes'],
  ['ProcessWrap', 'child processes'],
  ['FSEventWrap', 'file watchers'],
  ['TTYWrap', 'terminals'],
])

/** `still open: timers 2, sockets 1`, most numerous first: kinds and counts only, never an address or a path. */
const openNow = (resources: ReadonlyArray<string> | undefined) => {
  if (resources === undefined) return 'what is still open is unknown'
  if (resources.length === 0) return 'nothing is still open'
  const counts = [...Map.groupBy(resources, kind => resourceWords.get(kind) ?? kind)].map(([kind, all]) => ({ kind, count: all.length }))
  const listed = counts.toSorted((one, other) => other.count - one.count || one.kind.localeCompare(other.kind))

  return `still open: ${listed.map(({ kind, count }) => `${kind} ${String(count)}`).join(', ')}`
}

/** What a stopping server hands its exit guard: the runs it still holds, read only if the guard fires. */
export interface ServeExitArm {
  readonly arm: (held: Effect.Effect<ReadonlyArray<string>, unknown>) => Effect.Effect<void>
}

/**
 * A stopping `notre serve` that never ends (2026-12-14: a handed-off server reached its drain cap, wrote "stopped" and
 * lived on for 22 hours, renewing the lease of a run whose drive did not end when interrupted, so its thread showed
 * "Working" and every message only queued; SIGTERM ran the same teardown and only SIGKILL ended it).
 *
 * Once the server stops (a stop signal, a finished drain, the drain cap, its owner gone) the guard is armed: past the
 * grace it writes one line naming the runs still held and what is still open, then sends this process SIGKILL; the next server resumes those
 * runs from the journal. A teardown that ends trades it for an unreferenced timer: a clean exit is never held up by it,
 * and a process a fiber outside the teardown keeps alive still ends (2026-12-20: pid 28064 wrote "stopped" and lived 6
 * hours on its delegation follower's retry loop, the guard disarmed by the teardown that had ended).
 */
export class ServeExit {
  /** How long a stopping server may take to end: `NOTRECODE_SERVE_EXIT_GRACE_MS`, else 30 s. */
  static readonly grace = Config.option(Config.Int('NOTRECODE_SERVE_EXIT_GRACE_MS')).pipe(
    Effect.orElseSucceed(() => Option.none<number>()),
    Effect.map(Option.match({ onNone: () => Duration.seconds(30), onSome: Duration.millis })),
  )

  static readonly bounded = <A, E, R>(options: {
    readonly grace: Duration.Duration
    readonly report: (line: string) => Effect.Effect<void>
    readonly serving: (exit: ServeExitArm) => Effect.Effect<A, E, R>
  }): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const host = yield* Host
      const owned = Option.match(yield* Effect.serviceOption(ProcessOwnership), { onNone: () => true, onSome: owner => owner.owned })
      const armed = yield* Ref.make(Option.none<{ readonly held: Effect.Effect<ReadonlyArray<string>, unknown>; readonly guard: Fiber.Fiber<void> }>())
      const force = (held: Effect.Effect<ReadonlyArray<string>, unknown>) =>
        Effect.gen(function* () {
          // Read first: the reads below open timers of their own.
          const open = openNow(yield* host.activeResources)
          // The kernel may be half torn down: a read that fails or does not answer at once is not worth another wait.
          const runs = yield* held.pipe(
            Effect.timeoutOption('2 seconds'),
            Effect.catchCause(() => Effect.succeed(Option.none<ReadonlyArray<string>>())),
          )
          const named = Option.match(runs, {
            onNone: () => 'the runs it still holds could not be read',
            onSome: ids =>
              ids.length === 0 ? 'it holds no run' : `it still holds ${String(ids.length)} run(s) that did not end when stopped: ${ids.join(', ')}`,
          })
          yield* options.report(
            `still running ${Duration.format(options.grace)} after it stopped (pid ${String(host.pid)}); ${named}; ${open}; forcing the exit, the next \`notre serve\` resumes them from the journal`,
          )
          yield* host.signal({ pid: host.pid, signal: 'SIGKILL' }).pipe(Effect.ignore)
        }).pipe(Effect.withSpan('serve exit force'))
      const exit: ServeExitArm = {
        arm: held =>
          Effect.uninterruptible(
            Effect.gen(function* () {
              if (Option.isSome(yield* Ref.get(armed))) return
              // Detached: the guard has to outlive the very scope whose teardown it bounds.
              yield* Ref.set(armed, Option.some({ held, guard: yield* Effect.forkDetach(Effect.andThen(Effect.sleep(options.grace), force(held))) }))
            }),
          ),
      }
      const unreferenced = Effect.flatMap(
        Ref.get(armed),
        Option.match({
          onNone: () => Effect.void,
          onSome: guard =>
            owned
              ? Effect.andThen(
                  Fiber.interrupt(guard.guard),
                  // oxlint-disable-next-line notrecode/no-unscoped-timer -- it outlives every scope on purpose, and unref'd it never holds a clean exit
                  Effect.sync(() => setTimeout(() => Effect.runFork(force(guard.held)), Duration.toMillis(options.grace)).unref()),
                )
              : Fiber.interrupt(guard.guard),
        }),
      )

      return yield* options.serving(exit).pipe(Effect.ensuring(unreferenced))
    })
}
