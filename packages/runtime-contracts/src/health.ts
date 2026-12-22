import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { Cause, Effect, Option, Schema } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Source = Schema.NonEmptyString.check(Schema.isMaxLength(120))
const Problem = Schema.NonEmptyString.check(Schema.isMaxLength(500))
const Hint = Schema.NonEmptyString.check(Schema.isMaxLength(500))

const HealthState = Schema.Literals(['failing', 'recovered'])

/** One background failure, folded by `source` + `problem`: repeated failures raise `count`, never add rows. */
export const HealthEntry = Schema.Struct({
  /** `<source>|<problem>`: what `health.dismiss` takes. */
  key: Schema.String,
  /** The component that failed: `usage.record`, `inbox.observer`, `tracing.otlp`, … */
  source: Schema.String,
  problem: Schema.String,
  /** What to change or do next. */
  hint: Schema.String,
  state: HealthState,
  /** Failures since the entry was first reported or last recovered. */
  count: Count,
  firstAt: Count,
  lastAt: Count,
  /** The last error, cut at 500 characters. */
  lastError: Schema.NullOr(Schema.String),
  /** When the inbox was told about it; once per failing streak. */
  notifiedAt: Schema.NullOr(Count),
})
export type HealthEntry = typeof HealthEntry.Type

export const HealthReportInput = Schema.Struct({
  source: Source,
  problem: Problem,
  hint: Hint,
  error: Schema.optionalKey(Schema.String),
  /** `recovered` closes a failing streak (the next failure counts from 1 and may notify again). Default `failed`. */
  status: Schema.optionalKey(Schema.Literals(['failed', 'recovered'])),
  /**
   * For a check that measured a condition rather than a transient failure (storage past a threshold): the first report
   * notifies at once, whatever `notifyAfter`, and a streak still failing notifies again once this long passed.
   */
  notifyEveryMillis: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
})
export type HealthReportInput = typeof HealthReportInput.Type

/** `HealthReportInput` with writable fields, so `error` and `status` are set only when they have a value. */
type HealthReportFields = { -readonly [Key in keyof HealthReportInput]: HealthReportInput[Key] }

export class HealthStoreError extends Schema.TaggedError<HealthStoreError>()('HealthStoreError', {
  reason: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Check that the SQLite database under NOTRECODE_HOME is writable and not locked by another process, then retry.'),
    ),
  ),
}) {}

export const healthReport = defineOperation({
  id: 'health.report',
  kind: 'mutation',
  description:
    'Record that background work failed (or recovered) so it shows in health.list instead of only in a log; repeated failures notify the inbox once. Runs only when a plugin’s background work failed or the user asked.',
  input: HealthReportInput,
  output: Schema.Struct({ entry: HealthEntry, notified: Schema.Boolean }),
  error: HealthStoreError,
})

export const healthList = defineOperation({
  id: 'health.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'Background failures that would otherwise only be logged (failed usage records, inbox observers and deliveries, trace exports), newest first, each with a recovery hint.',
  input: Schema.Struct({
    source: Schema.optionalKey(Schema.String),
    /** Also list entries whose last report was a recovery. Default false. */
    includeRecovered: Schema.optionalKey(Schema.Boolean),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 }))),
  }),
  output: Schema.Struct({ entries: Schema.Array(HealthEntry) }),
  error: HealthStoreError,
})

export const healthDismiss = defineOperation({
  id: 'health.dismiss',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Remove a health entry (by `key` from health.list) once its cause is fixed; it comes back if the failure repeats. Runs only when the user asked.',
  input: Schema.Struct({ key: Schema.NonEmptyString }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: HealthStoreError,
})

const cut = (text: string) => (text.length > 500 ? `${text.slice(0, 497)}...` : text)

const TaggedFailure = Schema.Struct({ _tag: Schema.String, reason: Schema.optionalKey(Schema.String), message: Schema.optionalKey(Schema.String) })

/**
 * The boundary where a caught value becomes the one line `health.report` stores: `UsageStoreError: database is locked`
 * for a tagged error, the text itself for a string, else its string form.
 */
const decodeFailureText = (failure: unknown): string => {
  if (Schema.is(Schema.String)(failure)) return failure
  const tagged = Schema.decodeUnknownOption(TaggedFailure)(failure)
  if (Option.isNone(tagged)) return String(failure)
  const detail = tagged.value.reason ?? tagged.value.message ?? ''
  return detail === '' ? tagged.value._tag : `${tagged.value._tag}: ${detail}`
}

/**
 * Reports a background failure through `health.report`, for code that used to only log it. Never fails: without a
 * kernel in context or without the health plugin, the failure is still logged.
 */
export const reportHealth = (input: {
  readonly source: string
  readonly problem: string
  readonly hint: string
  readonly cause?: Cause.Cause<unknown> | undefined
  /** The failure: a string, or the error value (a tagged error is shown as `<tag>: <reason or message>`). */
  readonly error?: unknown
  readonly status?: 'failed' | 'recovered'
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    const kernel = yield* Effect.serviceOption(Kernel)
    if (Option.isNone(kernel)) return
    const error = input.error !== undefined ? decodeFailureText(input.error) : input.cause === undefined ? undefined : Cause.pretty(input.cause)
    const report: HealthReportFields = {
      source: cut(input.source),
      problem: cut(input.problem),
      hint: cut(input.hint),
    }
    if (error !== undefined) report.error = cut(error)
    if (input.status !== undefined) report.status = input.status
    yield* kernel.value.invoke(healthReport, report)
  }).pipe(
    Effect.catchCause(cause =>
      Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logDebug('health.report is unavailable; the failure stays in the log only', cause),
    ),
  )
