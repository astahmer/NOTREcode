import { Duration, Effect, FileSystem, Option, Path, Ref } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { makeLandingConsumer } from './landing-consumer.ts'
import { HookRules } from './landing-detach.ts'
import { makeLandingHostSteps, output } from './landing-host-steps.ts'
import { LaneBoard } from './landing-queue-state.ts'
import { type LandingDeps, ledgerOf, queueConfigOf } from './landing.ts'

/**
 * R3b-2: the fleet consumer inside `notre serve`, for `fleet.state: storage`. It is the consumer `landq.sh run` starts,
 * decision for decision (`makeLandingConsumer` over `makeLandingHostSteps`), on the stored ledger and under the same
 * `consumer.lock` lease, so a `landq.sh run` and this one never consume together: whichever holds the lease lands, and a
 * `landq.sh run` started while the server holds it exits at once (the rollback path stays one command).
 *
 * It differs from the CLI's in three ways. It never self-updates (the server restarts on a new build instead). It idles
 * on an empty queue instead of ending. And when its plugin generation is replaced or disabled it drains: no new batch
 * starts, the running lanes finish and record their verdicts, and only then is the lease released, so the next
 * generation's consumer (which retries the lease every heartbeat) takes over with no gate cut off. A server that dies
 * instead stops its heartbeat, and the next consumer takes the lease over and re-attaches to every gate still running (or
 * ended unrecorded) on its lander, recording each verdict once; it requeues a line only when its lander says the gate is
 * gone. On boot, before consuming, it appends to `ledger.tsv` the rows the table holds past the export's end.
 */
export const startServerConsumer = Effect.fn('landing server consumer start')(function* (input: {
  readonly deps: LandingDeps
  /** This server's pid: the lease names it and a take-over probes it with `kill -0`. */
  readonly pid: string
}) {
  const { deps } = input
  const provide = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, deps.fs),
      Effect.provideService(Path.Path, deps.path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, deps.spawner),
    )
  const { config } = yield* queueConfigOf(deps)
  const missing = yield* provide(
    HookRules.missing([
      { key: 'main_check', script: config.mainCheck },
      { key: 'delete_landed', script: config.deleteLanded },
    ]),
  )
  if (missing.length > 0) {
    yield* Effect.logWarning(
      `integration queue: the server consumer will not start, a hook in ${config.conf} names a file that is gone: ${missing.join('; ')}. Point each key at an existing script, or remove the line.`,
    )
    return
  }
  // The table is the source of truth: before any consume (and any import, which would read a shorter export as a
  // rotation), rows the export lacks are appended to it. A mismatch inside the shared lines is named, never rewritten.
  if (deps.mirror !== undefined) {
    const reconciled = yield* deps.mirror.reconcile.pipe(Effect.option)
    if (Option.isNone(reconciled))
      yield* Effect.logWarning('integration queue: the server consumer could not compare the ledger table with its export; it consumes anyway')
    else {
      const { appended, comparison } = reconciled.value
      if (appended > 0) yield* Effect.logInfo(`integration queue: appended ${String(appended)} ledger lines the export lacked`)
      if (!comparison.agree)
        yield* Effect.logWarning(
          `integration queue: the ledger table and its export differ at line ${String(comparison.ordinal ?? '?')}${comparison.reason === null ? '' : `: ${comparison.reason}`}. Compare them with landing.history before switching hosts.`,
        )
    }
  }
  const ledger = yield* ledgerOf(deps)
  const hostname = yield* provide(output('hostname', ['-s']))
  // R3b-3: the lanes as rows of plugin storage, `lane<n>` their export; reconciled on every lease take.
  // The rows export beside the ledger: a landq.conf whose queue folder is elsewhere keeps its lanes in files.
  const beside = deps.fleet !== undefined && deps.path.dirname(deps.fleet.ledger) === deps.path.resolve(config.directory)
  if (deps.queueState !== undefined && !beside)
    yield* Effect.logWarning(
      `integration queue: ${config.conf} names the queue folder ${config.directory}, not the ledger's; the lanes stay in its files. Point the fleet setting's ledger at ${config.directory}/ledger.tsv to keep them in storage.`,
    )
  const board = deps.queueState === undefined || !beside ? undefined : LaneBoard.of(deps.queueState, { lanes: config.limits.lanes, stored: true })
  const steps = yield* provide(makeLandingHostSteps({ config, ledger, pid: input.pid, hostname, board }))
  const draining = yield* Ref.make(false)
  const retry = Duration.seconds(Math.max(config.limits.heartbeat, 1))

  const consume = Effect.gen(function* () {
    let waitingOn = ''
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one lease attempt at a time: each waits for the previous holder
    while (!(yield* Ref.get(draining))) {
      const consumer = yield* provide(
        makeLandingConsumer({
          directory: config.directory,
          ledger,
          board,
          landers: config.landers,
          lanes: config.limits.lanes,
          laneMinPending: config.limits.laneMinPending,
          laneTrySeconds: config.limits.laneTry,
          pollMillis: config.limits.lanePoll * 1000,
          heartbeatSeconds: config.limits.heartbeat,
          pid: input.pid,
          hostname,
          kind: 'notre serve',
          stopWhenEmpty: false,
          ports: steps.ports,
          selfUpdate: Option.none(),
          drain: Ref.get(draining),
        }),
      )
      const holder = yield* provide(consumer.run())
      if (Option.isSome(holder) && holder.value !== waitingOn) {
        waitingOn = holder.value
        yield* Effect.logInfo(`integration queue: the server consumer waits for the consumer lease, held by ${holder.value}`)
      }
      if (Option.isNone(holder)) waitingOn = ''
      if (yield* Ref.get(draining)) return
      yield* Effect.sleep(retry)
    }
  }).pipe(
    Effect.catchCause(cause => Effect.logWarning('integration queue: the server consumer stopped; landq.sh run can take the lease', cause)),
    Effect.withSpan('landing server consumer run'),
  )

  // Detached so it can outlive the generation that started it while its lanes drain; the finalizer starts the drain.
  yield* Effect.forkDetach(consume)
  yield* Effect.addFinalizer(() => Ref.set(draining, true))
})
