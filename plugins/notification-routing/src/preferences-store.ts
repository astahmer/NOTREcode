import { inAppChannel, type RouteReason } from '@notrecode/runtime-contracts/notifications'
import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  NotificationSelectors,
  type NotificationSubjectRef,
  PreferenceDecision,
  type QuietHours,
  RoutingStorageFailure,
  WallClock,
  Weekday,
} from './contracts.ts'

/**
 * The preference rows one person owns: which channels each kind reaches, a mute, a device that cannot use a channel, and
 * their quiet hours. Every row is keyed by `(participant, installation)`, so the same participant id on another
 * installation never sees or changes these.
 */

/** Who a row belongs to: one participant id inside one installation. */
export interface Principal {
  readonly participant: string
  readonly installation: string | null
}

/** One stored rule: the kind and channel selectors it covers, and what it decides. */
export interface RuleRecord {
  readonly kind: string
  readonly subject: NotificationSubjectRef | null
  readonly channel: string
  readonly decision: PreferenceDecision
  readonly device: string | null
  readonly updatedAt: number
}

/** One stored quiet window; a `device` narrows it to one of the person's devices. */
export interface QuietRecord {
  readonly quiet: QuietHours
  readonly device: string | null
  readonly updatedAt: number
}

/** One rule a write stores. */
export interface RuleInput {
  readonly kind: string
  readonly subject: NotificationSubjectRef | null
  readonly channel: string
  readonly decision: PreferenceDecision
  readonly device: string | null
}

const RuleRow = Schema.Struct({
  kind: Schema.String,
  subject_kind: Schema.String,
  subject_id: Schema.String,
  channel: Schema.String,
  decision: PreferenceDecision,
  device: Schema.String,
  updated_at: Schema.Number,
})

const QuietRow = Schema.Struct({
  zone: Schema.String,
  days: Schema.String,
  start: WallClock,
  end: WallClock,
  breakthrough: Schema.NullOr(Schema.Number),
  device: Schema.String,
  updated_at: Schema.Number,
})

const decodeRuleRows = Schema.decodeUnknownEffect(Schema.Array(RuleRow))
const decodeQuietRows = Schema.decodeUnknownEffect(Schema.Array(QuietRow))

const failure = (message: string) =>
  new RoutingStorageFailure({
    message,
    hint: 'Check that the SQLite database under NOTRECODE_HOME is writable, then retry; the notification itself is unaffected.',
  })

/** One storage boundary: a SQLite or decoding error keeps its own tag when it already has one. */
const storageFailure = (error: unknown): RoutingStorageFailure =>
  error instanceof RoutingStorageFailure ? error : failure(error instanceof Error ? error.message.slice(0, 400) : String(error))

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-notification-routing',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE notification_routing_rules (
            participant TEXT NOT NULL,
            installation TEXT NOT NULL,
            device TEXT NOT NULL,
            kind TEXT NOT NULL,
            subject_kind TEXT NOT NULL,
            subject_id TEXT NOT NULL,
            channel TEXT NOT NULL,
            decision TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (participant, installation, device, kind, subject_kind, subject_id, channel)
          )`,
          // One window per person and device: the account row has `device = ''`, a device row narrows it.
          sql`CREATE TABLE notification_routing_quiet_hours (
            participant TEXT NOT NULL,
            installation TEXT NOT NULL,
            device TEXT NOT NULL,
            zone TEXT NOT NULL,
            days TEXT NOT NULL,
            start TEXT NOT NULL,
            end TEXT NOT NULL,
            breakthrough INTEGER,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (participant, installation, device)
          )`,
        ]),
      ),
    ),
  },
]

/** The specificity of one value, most specific first; the last component makes the newest write win an exact tie. */
const compareSpecificity = (left: ReadonlyArray<number>, right: ReadonlyArray<number>): number => {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * How many kind segments a selector's namespace names: `runs.*` names one, `runs.failure.*` names two. A narrower
 * namespace covers fewer kinds, so it says more about the kind being decided.
 */
const namespaceDepth = (selector: string): number => selector.slice(0, -2).split('.').length

/**
 * Subject, device, kind class, exact channel, then recency: a more specific rule always outranks a wilder one. The class
 * orders a global `*` below a namespace wildcard below an exact kind; within the wildcard class, the narrower namespace
 * wins, so `runs.failure.*` outranks `runs.*` whichever was written last.
 */
const specificity = (rule: RuleRecord): ReadonlyArray<number> => {
  const kindClass = rule.kind === '*' ? 0 : rule.kind.endsWith('.*') ? 1 : 2
  return [
    rule.subject === null ? 0 : 1,
    rule.device === null ? 0 : 1,
    kindClass,
    ...(kindClass === 1 ? [namespaceDepth(rule.kind)] : []),
    rule.channel === '*' ? 0 : 1,
    rule.updatedAt,
  ]
}

const quietSpecificity = (record: QuietRecord): ReadonlyArray<number> => [record.device === null ? 0 : 1, record.updatedAt]

/**
 * Whether one rule covers the channel being decided. A `*` channel rule is about interruptions, so it never covers the
 * in-app record: a mute silences a popup, not the row the person reads later. A device rule covers only an answer for
 * that device, so one phone's permission never silences the laptop.
 */
const covers = (input: {
  readonly rule: RuleRecord
  readonly kind: string
  readonly subject: NotificationSubjectRef | undefined
  readonly channel: string
  readonly device: string | undefined
}): boolean => {
  if (input.rule.device !== null && input.rule.device !== input.device) return false
  if (input.rule.channel === '*') {
    if (input.channel === inAppChannel) return false
  } else if (input.rule.channel !== input.channel) return false
  if (!NotificationSelectors.matchesKind({ selector: input.rule.kind, kind: input.kind })) return false
  if (input.rule.subject === null) return true
  return input.subject !== undefined && input.rule.subject.kind === input.subject.kind && input.rule.subject.id === input.subject.id
}

/** The effective decision for one recipient and channel, and the reason a surface can explain. */
export interface PreferenceDecisionResult {
  readonly decision: PreferenceDecision
  readonly reason: RouteReason
}

/** Which stored rule applies to one recipient and channel: the pure half of the routing decision. */
export class PreferenceRules {
  /**
   * The most specific matching rule wins. A channel a device cannot use is a fact, not a preference, so any
   * `unavailable` rule suppresses whatever else says.
   */
  static readonly decide = (input: {
    readonly rules: ReadonlyArray<RuleRecord>
    readonly kind: string
    /** Absent for a whole kind's answer, which no subject's own rule decides. */
    readonly subject: NotificationSubjectRef | undefined
    readonly channel: string
    readonly device: string | undefined
    /**
     * An opt-in channel (email) answers muted until a rule turns it on: a mailbox is outside the installation, so a
     * person chooses what reaches it. Absent, the channel is on by default like every interruption channel.
     */
    readonly optIn?: boolean | undefined
  }): PreferenceDecisionResult => {
    const covering = input.rules.filter(rule => covers({ rule, ...input }))
    if (covering.some(rule => rule.decision === 'unavailable')) return { decision: 'unavailable', reason: 'permission' }
    // Only a rule that names the opt-in channel itself turns it on: an "every channel" rule was written before it existed,
    // so an "every channel on" never decides it at all, and email a person turned on explicitly for a wider kind stays on
    // under a narrower "every channel on" (M51, D128). An "every channel" mute still silences it.
    const applicable = input.optIn === true ? covering.filter(rule => !(rule.channel === '*' && rule.decision === 'enabled')) : covering
    const winner = applicable.reduce<RuleRecord | undefined>(
      (best, rule) => (best === undefined || compareSpecificity(specificity(rule), specificity(best)) > 0 ? rule : best),
      undefined,
    )
    if (input.optIn === true && winner === undefined) return { decision: 'muted', reason: 'default' }
    if (winner === undefined) return { decision: 'enabled', reason: 'default' }
    return winner.decision === 'muted' ? { decision: 'muted', reason: 'mute' } : { decision: 'enabled', reason: 'preference' }
  }

  /** The window an answer for `device` uses: that device's own row wins over the account row, newest first. */
  static readonly quietWindow = (input: { readonly records: ReadonlyArray<QuietRecord>; readonly device: string | undefined }): QuietRecord | undefined =>
    input.records
      .filter(record => record.device === null || record.device === input.device)
      .reduce<QuietRecord | undefined>(
        (best, record) => (best === undefined || compareSpecificity(quietSpecificity(record), quietSpecificity(best)) > 0 ? record : best),
        undefined,
      )
}

/** One stored window as the person wrote it: a `breakthrough` flag is only present when they set one. */
const quietOf = (input: { readonly row: typeof QuietRow.Type; readonly days: ReadonlyArray<Weekday> }): QuietHours =>
  input.row.breakthrough === null
    ? { zone: input.row.zone, days: input.days, start: input.row.start, end: input.row.end }
    : { zone: input.row.zone, days: input.days, start: input.row.start, end: input.row.end, breakthrough: input.row.breakthrough === 1 }

export const makePreferencesStore = (options: { readonly sql: SqlClient.SqlClient }) => {
  const sql = options.sql

  const key = (principal: Principal) => [principal.participant, principal.installation ?? ''] as const

  const rules = (principal: Principal) =>
    Effect.gen(function* () {
      const [participant, installation] = key(principal)
      const rows = yield* sql`SELECT kind, subject_kind, subject_id, channel, decision, device, updated_at
        FROM notification_routing_rules WHERE participant = ${participant} AND installation = ${installation}`
      const decoded = yield* decodeRuleRows(rows).pipe(Effect.mapError(storageFailure))

      return decoded.map((row): RuleRecord => ({
        kind: row.kind,
        subject: row.subject_id === '' ? null : { kind: row.subject_kind, id: row.subject_id },
        channel: row.channel,
        decision: row.decision,
        device: row.device === '' ? null : row.device,
        updatedAt: row.updated_at,
      }))
    }).pipe(Effect.mapError(storageFailure), Effect.withSpan('notification routing read rules'))

  const quietWindows = (principal: Principal) =>
    Effect.gen(function* () {
      const [participant, installation] = key(principal)
      const rows = yield* sql`SELECT zone, days, start, end, breakthrough, device, updated_at
        FROM notification_routing_quiet_hours WHERE participant = ${participant} AND installation = ${installation}`
      const decoded = yield* decodeQuietRows(rows).pipe(Effect.mapError(storageFailure))
      return yield* Effect.forEach(decoded, row =>
        Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Weekday)))(row.days).pipe(
          Effect.mapError(storageFailure),
          Effect.map((days): QuietRecord => ({ quiet: quietOf({ row, days }), device: row.device === '' ? null : row.device, updatedAt: row.updated_at })),
        ),
      )
    }).pipe(Effect.mapError(storageFailure), Effect.withSpan('notification routing read quiet hours'))

  const saveRule = (input: { readonly principal: Principal; readonly rule: RuleInput; readonly at: number }) =>
    Effect.gen(function* () {
      const [participant, installation] = key(input.principal)
      const device = input.rule.device ?? ''
      const subjectKind = input.rule.subject?.kind ?? ''
      const subjectId = input.rule.subject?.id ?? ''
      yield* sql`INSERT INTO notification_routing_rules (participant, installation, device, kind, subject_kind, subject_id, channel, decision, updated_at)
        VALUES (${participant}, ${installation}, ${device}, ${input.rule.kind}, ${subjectKind}, ${subjectId}, ${input.rule.channel}, ${input.rule.decision}, ${input.at})
        ON CONFLICT (participant, installation, device, kind, subject_kind, subject_id, channel)
        DO UPDATE SET decision = ${input.rule.decision}, updated_at = ${input.at}`
    }).pipe(Effect.mapError(storageFailure), Effect.asVoid)

  /** Undo one mute: the interruption rule for that kind and subject, on that device. */
  const clearMute = (input: {
    readonly principal: Principal
    readonly kind: string
    readonly subject: NotificationSubjectRef | null
    readonly device: string | null
  }) =>
    Effect.gen(function* () {
      const [participant, installation] = key(input.principal)
      yield* sql`DELETE FROM notification_routing_rules
        WHERE participant = ${participant} AND installation = ${installation} AND device = ${input.device ?? ''}
          AND kind = ${input.kind} AND subject_kind = ${input.subject?.kind ?? ''} AND subject_id = ${input.subject?.id ?? ''}
          AND channel = '*' AND decision = 'muted'`
    }).pipe(Effect.mapError(storageFailure), Effect.asVoid)

  const saveQuiet = (input: { readonly principal: Principal; readonly quiet: QuietHours | null; readonly device: string | null; readonly at: number }) =>
    Effect.gen(function* () {
      const [participant, installation] = key(input.principal)
      const device = input.device ?? ''
      if (input.quiet === null) {
        yield* sql`DELETE FROM notification_routing_quiet_hours WHERE participant = ${participant} AND installation = ${installation} AND device = ${device}`
        return
      }
      const quiet = input.quiet
      const days = JSON.stringify(quiet.days)
      const breakthrough = quiet.breakthrough === undefined ? null : quiet.breakthrough ? 1 : 0
      yield* sql`INSERT INTO notification_routing_quiet_hours (participant, installation, device, zone, days, start, end, breakthrough, updated_at)
        VALUES (${participant}, ${installation}, ${device}, ${quiet.zone}, ${days}, ${quiet.start}, ${quiet.end}, ${breakthrough}, ${input.at})
        ON CONFLICT (participant, installation, device)
        DO UPDATE SET zone = ${quiet.zone}, days = ${days}, start = ${quiet.start}, end = ${quiet.end}, breakthrough = ${breakthrough}, updated_at = ${input.at}`
    }).pipe(Effect.mapError(storageFailure), Effect.asVoid)

  return { rules, quietWindows, saveRule, clearMute, saveQuiet }
}
