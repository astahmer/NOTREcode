import { type ActivityEntry, activityFailure, activityScan } from '@notrecode/activity/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Effect } from 'effect'
import { type HealthEntry, healthList } from './health-contracts.ts'

type ScanInput = typeof activityScan.input.Type

/** Newest first, at most `limit` rows at or after the window; an owner may over-return, `activity.list` re-filters. */
const inWindow = <A>(rows: ReadonlyArray<A>, input: { readonly since: number | null; readonly limit: number }, at: (row: A) => number) =>
  rows.filter(row => input.since === null || at(row) >= input.since).slice(0, input.limit)

const healthEntry = (entry: HealthEntry): ActivityEntry => ({
  id: `health:${entry.key}`,
  kind: 'health',
  at: entry.lastAt,
  level: entry.state === 'failing' ? 'error' : entry.state === 'unconfirmed' ? 'warn' : 'info',
  title:
    entry.state === 'failing'
      ? `${entry.source} keeps failing (${entry.count}×): ${entry.problem}`
      : entry.state === 'unconfirmed'
        ? `${entry.source} failure not seen since restart: ${entry.problem}`
        : `${entry.source} recovered: ${entry.problem}`,
  detail: entry.hint,
  thread: null,
  project: null,
  inspect: 'notre health list',
})

const scanHealth = (input: ScanInput) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const { entries } = yield* kernel.invoke(healthList, { includeRecovered: true, limit: input.limit })

    return inWindow(entries, input, entry => entry.lastAt).map(healthEntry)
  }).pipe(Effect.mapError(activityFailure))

/** `health`: background failures that would otherwise only be logged, each with its recovery hint. */
export const healthActivity = [whenLoaded(contribute(activityScan).impl({ name: 'activity-health', match: { keys: ['health'] }, run: scanHealth }))]
