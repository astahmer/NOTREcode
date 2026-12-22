import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'
import { RunInspection, TraceDetail, TraceSummary } from './traces-schemas.ts'

export { InspectorEvent, RunInspection, TraceDetail, TraceSpan, TraceSummary } from './traces-schemas.ts'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Limit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 }))

export class TraceStoreError extends Schema.TaggedError<TraceStoreError>()('TraceStoreError', {
  reason: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Check that the SQLite database under NOTRECODE_HOME is writable, or set plugins.builtin.tracing.config.store.enabled to false.'),
    ),
  ),
}) {}

export class TraceNotFound extends Schema.TaggedError<TraceNotFound>()('TraceNotFound', {
  traceId: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('List stored traces with `notre traces list`; old traces are dropped by plugins.builtin.tracing.config.store retention.'),
    ),
  ),
}) {}

export const tracesList = defineOperation({
  id: 'traces.list',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Traces the local trace store kept (one per top-level operation call), newest first, filtered by run, thread, operation or errors. Needs the tracing plugin.',
  input: Schema.Struct({
    runId: Schema.optionalKey(Schema.String),
    thread: Schema.optionalKey(Schema.String),
    operation: Schema.optionalKey(Schema.String),
    correlationId: Schema.optionalKey(Schema.String),
    /** Only traces with a failed span. */
    errors: Schema.optionalKey(Schema.Boolean),
    /** Epoch milliseconds, inclusive. */
    since: Schema.optionalKey(Count),
    limit: Schema.optionalKey(Limit),
  }),
  output: Schema.Struct({ traces: Schema.Array(TraceSummary) }),
  error: TraceStoreError,
})

export const tracesGet = defineOperation({
  id: 'traces.get',
  kind: 'query',
  exposure: ['admin'],
  description: 'One stored trace as a span tree: names, timing, status and identity attributes.',
  input: Schema.Struct({ traceId: Schema.NonEmptyString }),
  output: TraceDetail,
  error: Schema.Union([TraceStoreError, TraceNotFound]),
})

export const runsInspect = defineOperation({
  id: 'runs.inspect',
  kind: 'query',
  exposure: ['default'],
  description:
    'Everything known about one run in one place: its journal timeline, the span trees of the calls that drove it, the guard verdicts they met and the usage they recorded, and the model it answered on with why (first answer, pick, effort, failover with its reason). Needs the tracing plugin.',
  input: Schema.Struct({ runId: Schema.NonEmptyString }),
  output: RunInspection,
  error: TraceStoreError,
})
