import { type Contribution } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { SourceEvent } from '@notrecode/triggers/contracts'
import { triggerSource } from '@notrecode/triggers/source'
import { Duration, Effect, Option, Schema, Stream } from 'effect'
import { fleetWorkers, type WorkerSummary } from './contracts.ts'

/** The default poll interval: a worker joins or leaves on a human timescale, not a per-call one. */
const defaultEveryMs = 30_000

const WorkerConfig = Schema.Struct({
  on: Schema.optionalKey(Schema.Array(Schema.Literals(['joined', 'left']))).annotate({ description: 'Default both.' }),
  labels: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: 'Only workers that advertise every label.' }),
  everyMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3_600_000 })).annotate({ description: 'Poll interval in milliseconds, default 30000.' }),
  ),
})

const CursorShape = Schema.Struct({ ids: Schema.Array(Schema.String) })
const decodeCursor = Schema.decodeUnknownOption(CursorShape)

interface State {
  /** The ids the previous round saw; `null` until the source has looked once, so a start only records who is live. */
  readonly ids: ReadonlyArray<string> | null
  readonly first: boolean
}

/** The workers a trigger should see: live (a draining one takes nothing new, so it counts as gone) and carrying every label. */
const liveIds = (workers: ReadonlyArray<WorkerSummary>, labels: ReadonlyArray<string>) =>
  workers
    .filter(worker => !worker.draining && labels.every(label => worker.labels.includes(label)))
    .map(worker => worker.id)
    .sort()

const arrived = (id: string, event: 'joined' | 'left', ids: ReadonlyArray<string>): SourceEvent => ({
  key: `worker:${id}:${event}:${ids.join(',')}`,
  subject: `worker:${id}`,
  summary: `worker ${id} ${event}`,
  data: { workerId: id, event, live: ids },
  cursor: { ids },
})

/**
 * `fleet.worker`: a worker joined the coordinator (its lease is live) or left it (its lease ended, or it started
 * draining), polled from `fleet.workers`. The first round only records who is live, so starting a trigger on a busy
 * fleet does not report every worker as new; a failed read keeps the last known list and is retried next round.
 */
export const fleetWorkerSource: ReadonlyArray<Contribution> = triggerSource({
  type: 'fleet.worker',
  description: 'A fleet worker joined or left (draining counts as left), polled from fleet.workers.',
  config: WorkerConfig,
  describe: config => ({
    summary: `fleet workers ${(config.on ?? ['joined', 'left']).join('/')}${config.labels === undefined ? '' : ` with ${config.labels.join(', ')}`}`,
  }),
  events: (config, context) => {
    const everyMs = config.everyMs ?? defaultEveryMs
    const wanted = config.on ?? ['joined', 'left']
    const labels = config.labels ?? []
    const previous = Option.getOrNull(Option.map(decodeCursor(context.cursor), cursor => cursor.ids))
    return Stream.paginate<State, SourceEvent, never, Kernel>({ ids: previous, first: true }, state =>
      Effect.gen(function* () {
        if (!state.first) yield* Effect.sleep(Duration.millis(everyMs))
        const kernel = yield* Kernel
        const observed = yield* Effect.result(kernel.invoke(fleetWorkers, {}))
        if (observed._tag === 'Failure') {
          yield* Effect.logWarning(`fleet.worker: ${observed.failure._tag}; observed again in ${everyMs} ms`)
          return [[], Option.some({ ids: state.ids, first: false })] as const
        }

        const ids = liveIds(observed.success, labels)
        const next = Option.some({ ids, first: false })
        const checkpoint: SourceEvent = { key: null, subject: null, summary: '', data: null, cursor: { ids }, checkpoint: true }
        // The first observation records who is live; only a change after it is a join or a departure.
        if (state.ids === null) return [[checkpoint], next] as const
        const before = new Set(state.ids)
        const now = new Set(ids)
        const joined = wanted.includes('joined') ? ids.filter(id => !before.has(id)).map(id => arrived(id, 'joined', ids)) : []
        const left = wanted.includes('left') ? state.ids.filter(id => !now.has(id)).map(id => arrived(id, 'left', ids)) : []
        const events = [...joined, ...left]
        // A round nobody listens to still moves the cursor, so a restart compares against what was last seen.
        return [events.length === 0 ? [checkpoint] : events, next] as const
      }),
    )
  },
})
