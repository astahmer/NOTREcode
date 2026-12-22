import { type ActivityEntry, activityFailure, activityScan } from '@notrecode/activity/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Effect } from 'effect'
import { type DecisionEntry, decisionsRecent } from './decisions-contracts.ts'

/**
 * The observability kinds of the activity timeline, one bounded read each over a read this plugin already serves:
 * `decision` over `decisions.recent`. Nothing is stored for the timeline; every scan asks its own operation and maps the
 * rows field by field.
 *
 * `decision` is a host-only kind (`activityHostOnlyKinds`): its rows name what other participants did without recording
 * which participant did it, so `activity.list` withholds them from a caller that reached the kernel through a server.
 * Attributing them would mean recording the participant on every verdict.
 */

type ScanInput = typeof activityScan.input.Type

/** Newest first, at most `limit` rows at or after the window; an owner may over-return, `activity.list` re-filters. */
const inWindow = <A>(rows: ReadonlyArray<A>, input: { readonly since: number | null; readonly limit: number }, at: (row: A) => number) =>
  rows.filter(row => input.since === null || at(row) >= input.since).slice(0, input.limit)

const decisionEntry = (entry: DecisionEntry): ActivityEntry => ({
  id: `decision:${entry.sequence}`,
  kind: 'decision',
  at: entry.at,
  // A denial is the one verdict that stopped work; an ask, a defer and an approved allow are informational.
  level: entry.verdict._tag === 'Deny' ? 'warn' : 'info',
  title:
    entry.verdict._tag === 'Allow'
      ? entry.approvedBy === undefined
        ? `${entry.operationId} allowed`
        : `${entry.operationId} approved by ${entry.approvedBy}`
      : `${entry.operationId} ${entry.verdict._tag.toLowerCase()}`,
  detail: entry.verdict._tag === 'Ask' || entry.verdict._tag === 'Deny' ? entry.verdict.reason : null,
  thread: null,
  project: null,
  inspect: 'notre decisions',
})

const scanDecisions = (input: ScanInput) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const { entries } = yield* kernel.invoke(decisionsRecent, { limit: input.limit })

    // decisions.recent answers oldest last: take the newest `limit` of the window.
    return inWindow(entries.toReversed(), input, entry => entry.at).map(decisionEntry)
  }).pipe(Effect.mapError(activityFailure))

/** `decision`: the guard verdicts this installation recorded, newest first. Host-only (see the module comment). */
export const decisionsActivity = [whenLoaded(contribute(activityScan).impl({ name: 'activity-decisions', match: { keys: ['decision'] }, run: scanDecisions }))]
