import { defineOperation } from '@notrecode/kernel/operation'
import { Option, Schema } from 'effect'
import { Since } from './since.ts'

/** The window format, for another plugin's query that takes one: it reaches it here, never through this plugin's runtime code. */
export { Since, sinceMillis } from './since.ts'

/**
 * What happened recently, as one timeline: `activity.list` fans out over the kinds owners contribute to the internal
 * `activity.scan` seam, merges newest first and reports each kind (`ok`, `unavailable`, `failed`, `withheld`) beside the
 * entries, so one unreadable or forbidden kind never hides the others. Nothing is stored here: every call is one bounded
 * read per kind.
 */

/** How loud an entry is. `error` outranks `warn`, which outranks `info`; `activity.list` filters by minimum level. */
export const ActivityLevel = Schema.Literals(['info', 'warn', 'error'])
export type ActivityLevel = typeof ActivityLevel.Type

/** One thing that happened, enumerated per field: an owner's row is never spread in. */
export const ActivityEntry = Schema.Struct({
  /** `<kind>:<key>`, the key being the owner's own identity (a run id, a trace id, a session id). */
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*:.+$/)),
  /** The kind an owner contributes under, the same key `activity.scan` dispatched on. */
  kind: Schema.String,
  /** Epoch milliseconds. */
  at: Schema.Int,
  level: ActivityLevel,
  /** One line, at most 200 characters: `activity.list` truncates a longer title. */
  title: Schema.String,
  /** What happened and why it matters, at most 500 characters; null when the owner has nothing more to say. */
  detail: Schema.NullOr(Schema.String),
  thread: Schema.NullOr(Schema.String),
  project: Schema.NullOr(Schema.String),
  /** The command that digs in (`notre runs show <id>`), or null when the owner has no deeper read. */
  inspect: Schema.NullOr(Schema.String),
})
export type ActivityEntry = typeof ActivityEntry.Type

/** What `activity.list` says about one kind: listed, no owner, unreadable, or the caller may not read it. */
const KindState = Schema.Literals(['ok', 'unavailable', 'failed', 'withheld'])
type KindState = typeof KindState.Type

/** What `activity.list` answers per configured kind, beside the entries: one kind never hides the others. */
export const KindReport = Schema.Struct({
  kind: Schema.String,
  state: KindState,
  /**
   * Rows the kind contributed after the timeline filters, before `limit` cut the merged list; `ok` with `0` means the
   * kind had nothing in the window, which is not the same as `unavailable` or `withheld`.
   */
  count: Schema.Int,
  /** Why the kind is unavailable, failed or withheld, in a sentence a caller can act on; null for `ok`. */
  message: Schema.NullOr(Schema.String),
})
export type KindReport = typeof KindReport.Type

/**
 * What an owner's scan reports when its own read failed: the seam carries one failure type, so `activity.list` can name
 * the kind that failed without hiding the others.
 */
export class ActivityFailure extends Schema.TaggedError<ActivityFailure>()('ActivityFailure', {
  message: Schema.String,
  hint: Schema.optional(Schema.String),
}) {}

const FailureDetails = Schema.Struct({ message: Schema.String, hint: Schema.optionalKey(Schema.String) })
const decodeFailureDetails = Schema.decodeUnknownOption(FailureDetails)

/** The message and recovery hint of any failure, as an `ActivityFailure` an owner's contribution may fail with. */
export const activityFailure = (error: unknown): ActivityFailure => {
  const details = decodeFailureDetails(error)
  if (Option.isSome(details)) return new ActivityFailure(details.value)
  return new ActivityFailure({ message: error instanceof Error ? error.message : String(error) })
}

/**
 * The read each kind needs, by kind. `activity.list` checks the caller's `CallerGrant` against this before scanning: a
 * kind missing from this table fails closed (withheld), so a new kind is never readable by a restricted caller by
 * forgetting to declare its read. Nested `kernel.invoke` does not re-check exposure, so without this `activity.list`
 * would launder an `@admin` read such as `server.history` to a `@default` caller.
 */
const activityKindReads = {
  run: 'runs.list',
  decision: 'decisions.recent',
  trace: 'traces.list',
  health: 'health.list',
  trigger: 'triggers.history',
  plugin: 'plugins.history',
  session: 'server.history',
} satisfies Readonly<Record<string, string>>

/**
 * Kinds whose rows name what other participants did, without recording which participant did it: a `decision` names the
 * operation and the guard, a `trace` the spans of a call, and neither carries the caller. A caller that reached this
 * kernel through a server cannot prove an entry is its own, so it gets no rows from them and the kind is reported
 * `withheld`; only the installation owner's own session (the `CallerOwner` flag the server sets) and a caller on the host
 * (no `CallerGrant`, the person at the keyboard) read them. Attributing them would mean recording the participant on every
 * verdict and every trace.
 */
export const activityHostOnlyKinds: ReadonlySet<string> = new Set(['decision', 'trace'])

const readsByKind = new Map(Object.entries(activityKindReads))

/** The read a kind needs, or undefined when it declares none: `activity.list` withholds an undeclared kind. */
export const activityKindRead = (kind: string): string | undefined => readsByKind.get(kind)

/** The kinds the timeline fans out over when it is not configured: every source that persists a history row. */
export const defaultActivityKinds = ['run', 'decision', 'trace', 'health', 'trigger', 'plugin', 'session'] as const

/**
 * The half of the seam each owner implements: one bounded read of its own kind, newest first, narrowed by the window and
 * limit `activity.list` passes. Internal: an agent calls `activity.list`, never a kind.
 */
export const activityScan = defineOperation({
  id: 'activity.scan',
  kind: 'query',
  description:
    'Internal seam: reads the recent entries one kind of owner holds (runs, decisions, traces, background failures, trigger runs, plugin generations, server sessions), narrowed to a time window and a limit. Owners contribute an implementation matched on the kind; activity.list fans out over the configured kinds and re-applies every filter. Read-only.',
  seam: true,
  input: Schema.Struct({
    kind: Schema.String,
    /** Epoch milliseconds: rows older than this are the owner's to drop, and activity.list drops them anyway. */
    since: Schema.NullOr(Schema.Int),
    limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
  output: Schema.Array(ActivityEntry),
  error: ActivityFailure,
  matchKey: input => input.kind,
})

/**
 * The one read: merge every configured kind newest first, apply the window, kind, thread, project and minimum-level
 * filters to the merged list, cut to `limit`, and report each kind beside the entries.
 */
export const activityList = defineOperation({
  id: 'activity.list',
  kind: 'query',
  exposure: ['default'],
  // Fans out over the seam implementations the loaded plugins register (the kinds it reports as unread otherwise).
  readsSeams: true,
  description:
    'What happened recently in this installation: runs, guard decisions, traces, background failures, trigger runs, plugin generations and server sessions, one timeline newest first, with the kinds that could not be read. Read-only. Kinds you may not read are reported withheld.',
  input: Schema.Struct({
    since: Schema.optionalKey(Since).annotate({ description: 'How far back to look: 30m, 2h, 7d. Default: every row the kinds still keep.' }),
    kinds: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: 'Only these kinds. Default: the configured ones.' }),
    thread: Schema.optionalKey(Schema.String).annotate({ description: 'Only entries about this thread.' }),
    project: Schema.optionalKey(Schema.String).annotate({ description: 'Only entries about this project (its absolute path).' }),
    level: Schema.optionalKey(Schema.Literals(['warn', 'error'])).annotate({
      description: 'Minimum level: warn drops info, error keeps only errors.',
    }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))).annotate({
      description: 'Newest n entries. Default 100.',
    }),
  }),
  output: Schema.Struct({ entries: Schema.Array(ActivityEntry), kinds: Schema.Array(KindReport) }),
})
