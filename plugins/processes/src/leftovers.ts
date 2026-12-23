import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import {
  type LeftoverOwner,
  leftoverFailure,
  leftoversDisown,
  leftoversReap,
  leftoversScan,
  type Outcome,
  type OwnedRecord,
} from '@notrecode/leftovers/contracts'
import type { Owners } from '@notrecode/leftovers/owners'
import type { Leftover } from '@notrecode/leftovers/contracts'
import { Effect, Schema } from 'effect'
import type { Attention } from './attention.ts'
import { Process } from './contracts.ts'
import type { SupervisorClient } from './supervisor/client.ts'

/** A leftover's stop gets the same grace `processes.stop` gives by default. */
const stopGraceMs = 5_000
const stopTimeoutMs = 30_000

/**
 * The processes side of the leftovers seam: a record the supervisor marked `orphaned` (the process is alive but its
 * output is no longer captured, because the supervisor that owned it restarted). The age threshold is not applied: lost
 * output makes it a leftover at once. Only records this installation's supervisor holds are listed, and removal stops
 * through the supervisor's own `stop`, never by signalling a pid.
 *
 * It talks to the supervisor directly rather than through `processes.list`, so the kind still lists and removes while
 * the `processes` plugin is disabled. Each item names its owner from the ledger `processes.start` writes
 * (`owned:process/<name>`): the thread, run, test or person that asked for it, so `leftovers.list` can say whether that
 * owner is gone.
 */
export const processLeftovers = (options: { readonly owners: Owners; readonly client: SupervisorClient; readonly attention?: Attention | undefined }) => {
  const ownerOfProcess = (entries: ReadonlyArray<OwnedRecord>, name: string): LeftoverOwner | null =>
    entries.find(entry => entry.id === `owned:process/${name}`)?.owner ?? null

  /** The ledger; one it cannot read names no owner, so the process still lists (without one). */
  const ledger = options.owners.list.pipe(Effect.orElseSucceed((): ReadonlyArray<OwnedRecord> => []))

  /** A build that cannot start the supervisor owns no processes, unless another process started one for this home. */
  const listed = Effect.gen(function* () {
    if (!options.client.spawnable && !(yield* options.client.attach)) return []
    return yield* options.client.call({ op: 'list', input: {}, output: Schema.Array(Process) })
  })

  const scan = () =>
    Effect.gen(function* () {
      const [processes, owners] = yield* Effect.all([listed, ledger], { concurrency: 'unbounded' })

      return processes
        .filter(record => record.status === 'orphaned')
        .map((record): Leftover => ({
          id: `process:${record.name}`,
          kind: 'process',
          title: record.name,
          detail: `${record.command} (pid ${record.pid ?? 'gone'}) is alive but its output is no longer captured; removing stops it through its supervisor`,
          since: record.updatedAt,
          removable: true,
          blocker: null,
          owner: ownerOfProcess(owners, record.name),
          ownerGone: false,
        }))
    }).pipe(Effect.withSpan('leftovers scan processes'), Effect.mapError(leftoverFailure))

  /** One stop under the supervisor, then the ledger row and the notification cursor go with the process they named. */
  const stop = (kernel: KernelShape, name: string) =>
    Effect.gen(function* () {
      yield* options.client.call({ op: 'stop', input: { name, timeoutMs: stopGraceMs }, output: Process, timeoutMs: stopTimeoutMs })
      yield* kernel.invoke(leftoversDisown, { id: `owned:process/${name}` }).pipe(Effect.ignore)
      if (options.attention !== undefined) yield* options.attention.forget(name)
    })

  const reap = (input: { readonly ids: ReadonlyArray<string> }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const fresh = yield* scan()
      const byId = new Map(fresh.map(item => [item.id, item]))
      return yield* Effect.forEach(
        input.ids,
        (id): Effect.Effect<Outcome> => {
          const item = byId.get(id)
          if (item === undefined || !item.removable) return Effect.succeed({ id, removed: false, message: 'Not a current leftover: run leftovers.list again.' })
          return stop(kernel, id.slice('process:'.length)).pipe(
            Effect.map((): Outcome => ({ id, removed: true, message: 'Stopped.' })),
            Effect.catch((error): Effect.Effect<Outcome> =>
              Effect.succeed({ id, removed: false, message: `Stopping the process failed: ${leftoverFailure(error).message}` }),
            ),
          )
        },
        { concurrency: 2 },
      )
    }).pipe(Effect.withSpan('leftovers reap processes'), Effect.mapError(leftoverFailure))

  /** Contributed under kind `process`, only when the leftovers plugin is loaded too. */
  return [
    whenLoaded(contribute(leftoversScan).impl({ name: 'processes', match: { keys: ['process'] }, run: scan })),
    whenLoaded(contribute(leftoversReap).impl({ name: 'processes', match: { keys: ['process'] }, run: reap })),
  ]
}
