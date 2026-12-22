import { type ActivityEntry, activityFailure, activityScan } from '@notrecode/activity/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect } from 'effect'
import { type TraceSummary, tracesList } from './traces-contracts.ts'

type ScanInput = typeof activityScan.input.Type

/** Newest first, at most `limit` rows at or after the window; an owner may over-return, `activity.list` re-filters. */
const inWindow = <A>(rows: ReadonlyArray<A>, input: { readonly since: number | null; readonly limit: number }, at: (row: A) => number) =>
  rows.filter(row => input.since === null || at(row) >= input.since).slice(0, input.limit)

const traceEntry = (trace: TraceSummary): ActivityEntry => ({
  id: `trace:${trace.traceId}`,
  kind: 'trace',
  at: trace.startedAt,
  level: 'error',
  title: `${trace.name} failed (${TextKit.plural({ count: trace.errors, one: 'error span' })})`,
  detail: null,
  thread: trace.thread,
  project: null,
  inspect: `notre traces get ${trace.traceId}`,
})

const scanTraces = (input: ScanInput) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const query = { errors: true, limit: input.limit }
    const { traces } = yield* kernel.invoke(tracesList, input.since === null ? query : { ...query, since: input.since })

    return inWindow(traces, input, trace => trace.startedAt).map(traceEntry)
  }).pipe(Effect.mapError(activityFailure))

/** `trace`: traces that hold an error span, so the timeline carries failures and not one row per successful call. */
export const tracesActivity = [whenLoaded(contribute(activityScan).impl({ name: 'activity-traces', match: { keys: ['trace'] }, run: scanTraces }))]
