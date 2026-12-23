import * as NodeServices from '@effect/platform-node/NodeServices'
import { HeavyRuns } from '@notrecode/host/heavy-runs'
import { Effect } from 'effect'
import { FullRunGuard } from '../vitest/full-run-guard.ts'

/**
 * The heavy/light line for this repository's own entry points (orchestrator's decision, 2026-12-22; the owner may veto).
 * Heavy is the work that made a laptop unusable while agents ran: a vitest run that reaches the `system` or `acceptance`
 * project, a web build, a whole typecheck. A run of one or two unit files — or a `vitest related` run — is light, and
 * everything else is never queued at all: queueing cheap reads and shells would turn every agent's small step into a
 * wait.
 *
 * The queue itself is `@notrecode/host`'s `HeavyRuns`: files in one directory per user, so whichever agent or plain
 * shell starts the command meets the same two slots.
 */

/** The projects whose run starts hundreds of servers, browsers and daemons. */
const heavyProjects = new Set(['system', 'acceptance'])

/** The files those two projects collect, as a filter on the command line names them. */
const heavyFile = /\.system\.test\.ts$|^verification\/acceptance\//u

/**
 * Whether this `vitest` command line is the heavy kind, decided from what it selects. A named project settles it; with no
 * `--project`, the filters do: no filter is every project (`system` included), a filter that names a system or
 * acceptance file is heavy, and a filter that names anything else — `pnpm exec vitest run <one unit file>`, a
 * `vitest related` run — is light, whatever project it falls in.
 */
const isHeavyVitestRun = (argv: ReadonlyArray<string>): boolean => {
  const shape = FullRunGuard.shapeOf(argv)
  if (shape.projects.some(project => heavyProjects.has(project))) return true
  if (shape.projects.length > 0) return shape.filters.some(filter => heavyFile.test(filter))

  return shape.filters.length === 0 || shape.filters.some(filter => heavyFile.test(filter))
}

/** The command that runs the same files on the fleet, for the line a queued run prints. */
const fleetOf = (argv: ReadonlyArray<string>): string => {
  const shape = FullRunGuard.shapeOf(argv)
  const project = shape.projects.find(each => heavyProjects.has(each)) ?? 'system'

  return ['node --run test:remote --', project, ...shape.filters].join(' ')
}

/** What a caller says about the work it is about to start. */
interface HeavyWork {
  /** What the slot file records, bounded: a command line, never an environment. */
  readonly command: string
  /** The checkout the work belongs to: the same command in the same workspace is the same place in line. */
  readonly workspace: string
  /** The command that moves this work to the fleet, printed when the wait ends. */
  readonly fleet: string
  /** CI and a run in the hosts' queue never wait here: both set `CI`, and a shard is CI's job. */
  readonly sharded?: boolean | undefined
}

const env = (): Readonly<Record<string, string | undefined>> => globalThis.process?.env ?? {}

/** Takes a slot, or reports the place in line: the admission itself, for a caller already inside an Effect. */
const admit = (work: HeavyWork) => HeavyRuns.admit({ env: env(), ...work })

/** The cores this machine has, so an admitted run can cap its workers at a quarter of them. */
const cores = Effect.map(HeavyRuns.machine, machine => machine.cores)

/**
 * The line a queued run prints, and the code it ends with: `75` is "temporary failure" to a shell, so a script around it
 * knows nothing broke, and the sentence says the same to a person.
 */
const queuedExit = 75

/** What the queue answered, as the caller needs it: whether this machine itself let the run in. */
type AdmissionTag = 'Admitted' | 'Inherited' | 'Skipped' | 'Queued'

/**
 * Awaits the queue before a run starts, and hands the slot on to everything it starts. A queued run prints one line and
 * ends with `75` rather than failing: the same command run again keeps the place it already had.
 */
const admitOrExit = async (work: HeavyWork): Promise<AdmissionTag> => {
  const admission = await Effect.runPromise(admit(work).pipe(Effect.provide(NodeServices.layer)))
  if (admission._tag === 'Queued') {
    console.log(HeavyRuns.queuedLine({ position: admission.position, running: admission.running, fleet: work.fleet }))
    globalThis.process?.exit(queuedExit)

    return 'Queued'
  }
  if (admission._tag === 'Admitted') {
    if (globalThis.process !== undefined) globalThis.process.env[HeavyRuns.heavySlotVariable] = admission.token
    return 'Admitted'
  }
  // A skip says why only when a person asked for it: CI and a fleet shard are not a decision to report on every run.
  if (admission._tag === 'Skipped' && admission.reason.startsWith(`${HeavyRuns.heavyQueueVariable}=`)) console.log(`heavy queue skipped: ${admission.reason}`)

  return admission._tag
}

/**
 * The workers a run may use. Only a run this machine admitted is capped, at a quarter of the cores per slot: a run that
 * skipped the queue — CI, a landing gate, a fleet worker, or light work — keeps the workers it always had, because a cap
 * there would slow every gate for a queue it never met.
 */
const workersFor = (input: { readonly admission: AdmissionTag | undefined; readonly cores: number; readonly fallback: number }): number =>
  input.admission === 'Admitted' ? HeavyRuns.workerCapOf({ cores: input.cores }) : input.fallback

/** The cores of this machine, for a caller that sets a worker cap before the run starts. */
const coresNow = (): Promise<number> => Effect.runPromise(cores.pipe(Effect.provide(NodeServices.layer)))

export const HeavyQueue = {
  isHeavyVitestRun,
  fleetOf,
  admit,
  admitOrExit,
  workersFor,
  coresNow,
  queuedExit,
} as const
