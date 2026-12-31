import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CallerOwner } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Clock, Effect, Option } from 'effect'
import {
  type ActivityEntry,
  activityFailure,
  activityHostOnlyKinds,
  activityKindRead,
  activityList,
  type ActivityLevel,
  activityScan,
  defaultActivityKinds,
  type KindReport,
} from './contracts.ts'
import { sinceMillis } from './since.ts'

export interface ActivityOptions {
  /** The kinds to fan out over. Default: every source that persists a history row. */
  readonly kinds?: ReadonlyArray<string>
  /** Newest n entries `activity.list` returns when the caller names none. Default 100. */
  readonly limit?: number
}

/** One kind's scan result: its report plus what it listed. */
type KindBucket = KindReport & { readonly entries: ReadonlyArray<ActivityEntry> }

const defaultLimit = 100
const titleLimit = 200
const detailLimit = 500
/** `info` drops at `warn`, `warn` drops at `error`. */
const levelRank = { info: 0, warn: 1, error: 2 } satisfies Record<ActivityLevel, number>

const truncate = (value: string, limit: number): string => (value.length <= limit ? value : value.slice(0, limit))

const withheldMessage = (kind: string, read: string | undefined): string =>
  read === undefined
    ? `Kind ${kind} declares no read in activityKindReads, so your caller grant cannot cover it. Ask an admin, or run \`notre activity\` on the NOTREcode server.`
    : `Your caller grant does not include ${read}, the read kind ${kind} needs. Ask an admin, or run \`notre activity\` on the NOTREcode server.`

/** A kind the caller's grant does not cover: reported with the read to ask for, and no rows. */
const withheld = (kind: string, read: string | undefined): KindBucket => ({
  kind,
  state: 'withheld',
  count: 0,
  message: withheldMessage(kind, read),
  entries: [],
})

/** A kind that names other participants' work without recording who did it: a restricted caller cannot prove one is its own. */
const hostOnly = (kind: string): KindBucket => ({
  kind,
  state: 'withheld',
  count: 0,
  message: `Kind ${kind} entries name other participants' operations and carry no participant of their own, so a restricted caller cannot prove one is its own. Ask an admin, or run \`notre activity\` on the NOTREcode server.`,
  entries: [],
})

/**
 * The activity timeline: `activity.list` fans out over the configured kinds, merges newest first and reports each kind,
 * so one unreadable kind never hides the others. Each owner (runs, observability, triggers, plugin-host, server-clients)
 * contributes an impl of the internal `activity.scan` matched on its kind key; a kind with no owner is reported
 * `unavailable`.
 *
 * A caller that reached this kernel through a server carries a `CallerGrant`; before scanning a kind this plugin checks
 * the read the kind needs (`activityKindReads`). A missing grant, or a kind absent from that table, is `withheld` with a
 * hint and no rows: nested `kernel.invoke` does not re-check exposure, so this is what keeps `activity.list` (a
 * `@default` read) from laundering `server.history` or `traces.list` to a restricted caller. The one exception is the
 * installation owner's own session (`CallerOwner`): it is the person at this machine over a transport, so the host-only
 * kinds stay readable there.
 *
 * The exposure entries are data in `src/exposures.ts`; the built-in entry (`src/builtin.ts`) turns them into
 * contributions.
 */
export const activityPlugin = (options: ActivityOptions = {}) =>
  definePlugin({
    id: 'activity',
    version: '0.1.0',
    operations: [activityScan, activityList],
    // Building the fan-out reads no service: the contribution resolves the kernel when it runs.
    setup: Effect.sync(() => {
      const configured = [...new Set(options.kinds ?? defaultActivityKinds)]
      const limitDefault = options.limit ?? defaultLimit

      /** One kind's scan: a withheld kind, a missing owner or a failed scan is a report, never a failed timeline. */
      const readKind = (kind: string, since: number | null, limit: number) =>
        Effect.gen(function* () {
          const grant = yield* CallerGrant
          if (grant !== undefined) {
            const read = activityKindRead(kind)
            if (read === undefined || !grant.has(read)) return withheld(kind, read)
            // The owner at their own machine is not a restricted caller: decisions and traces stay visible there.
            const owner = yield* CallerOwner
            if (activityHostOnlyKinds.has(kind) && !owner) return hostOnly(kind)
          }
          const kernel = yield* Kernel
          return yield* kernel.invoke(activityScan, { kind, since, limit }).pipe(
            Effect.map((entries): KindBucket => ({
              kind,
              state: 'ok',
              count: entries.length,
              message: null,
              entries: entries.map((entry): ActivityEntry => ({
                id: entry.id,
                kind: entry.kind,
                at: entry.at,
                level: entry.level,
                title: truncate(entry.title, titleLimit),
                detail: entry.detail === null ? null : truncate(entry.detail, detailLimit),
                thread: entry.thread,
                project: entry.project,
                inspect: entry.inspect,
              })),
            })),
            Effect.catchTag('ResolutionError', (error): Effect.Effect<KindBucket> =>
              Effect.succeed({
                kind,
                state: error.kind === 'MissingImpl' ? 'unavailable' : 'failed',
                count: 0,
                message: error.kind === 'MissingImpl' ? `Enable the plugin that owns ${kind} activity, or drop it from activity.kinds.` : error.message,
                entries: [],
              }),
            ),
            Effect.catch((error): Effect.Effect<KindBucket> => {
              const failure = activityFailure(error)
              return Effect.succeed({
                kind,
                state: 'failed',
                count: 0,
                message: `Reading ${kind} activity failed: ${failure.message}${failure.hint === undefined ? '' : ` ${failure.hint}`}`,
                entries: [],
              })
            }),
          )
        })

      const list = (input: typeof activityList.input.Type) =>
        Effect.gen(function* () {
          const requested = [...new Set(input.kinds ?? configured)]
          const limit = input.limit ?? limitDefault
          // The input Schema already refused a window it cannot read, so one this read cannot answer means no window.
          const window = input.since === undefined ? Option.none<number>() : sinceMillis(input.since)
          const cutoff = Option.isNone(window) ? null : (yield* Clock.currentTimeMillis) - window.value
          const buckets = yield* Effect.forEach(requested, kind => readKind(kind, cutoff, limit), { concurrency: 4 })

          const level = input.level
          const filtered = buckets
            .flatMap(bucket => bucket.entries)
            .filter(
              entry =>
                (cutoff === null || entry.at >= cutoff) &&
                (level === undefined || levelRank[entry.level] >= levelRank[level]) &&
                (input.thread === undefined || entry.thread === input.thread) &&
                (input.project === undefined || entry.project === input.project),
            )
          const counts = new Map<string, number>()
          for (const entry of filtered) counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1)
          return {
            entries: filtered.toSorted((left, right) => right.at - left.at || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)).slice(0, limit),
            kinds: buckets.map(({ kind, state, message }): KindReport => ({ kind, state, count: counts.get(kind) ?? 0, message })),
          }
        }).pipe(Effect.withSpan('activity list', { attributes: { kinds: (input.kinds ?? configured).length } }))

      return [
        // No view of its own: the timeline is the Inbox's Activity section (`@notrecode/inbox`), so the reading is all
        // this plugin contributes to the page (owner, 2026-12-18).
        contribute(activityList).impl({ name: 'fan-out', strength: 'default', run: list }),
      ]
    }),
  })
