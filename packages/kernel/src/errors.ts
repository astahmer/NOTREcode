import { Schema, SchemaGetter } from 'effect'
import { resolutionHint } from './hints.ts'

/**
 * What a call that needs a person would change, as its guard read it: what holds now beside what would hold after a yes.
 * A guard gives it with its `Ask`, so every surface draws the same card without knowing the operation.
 *
 * A yes covers this change only: the grant names `target` and `stamp`, and the kernel asks again when the guard reads
 * another one at the moment the call runs.
 */
export const ProposedChange = Schema.Struct({
  /** What the change does, as a sentence a person reads first. */
  title: Schema.String,
  /** What would change, by a stable id: a "no" holds for it, and two asks about it are the same ask. */
  target: Schema.String,
  /** Differs as soon as the state the ask was made against, or what it asks for, differs. Never shown. */
  stamp: Schema.String,
  /** Keep related rows together when their order carries meaning. */
  preserveRowOrder: Schema.optionalKey(Schema.Boolean),
  rows: Schema.Array(Schema.Struct({ label: Schema.String, now: Schema.String, after: Schema.String })),
  /** What else the person should know before they answer: whom it touches, what is spent. Not part of what a yes covers. */
  notes: Schema.Array(Schema.String),
  /**
   * Notes that move while the request waits: `asked` as they read then, and the query that answers `{ notes }` as they
   * are now, so a card opened later shows today's numbers.
   */
  notesNow: Schema.optionalKey(Schema.Struct({ asked: Schema.Array(Schema.String), operationId: Schema.String, input: Schema.Json })),
})
export type ProposedChange = typeof ProposedChange.Type

/**
 * The recovery path: what to change or do next. Optional on the wire so peers built before it still decode; every
 * kernel construction site fills it.
 */
const hint = Schema.optional(Schema.String)

export class OperationDenied extends Schema.TaggedError<OperationDenied>()('OperationDenied', {
  operationId: Schema.String,
  reason: Schema.String,
  by: Schema.String,
  hint,
}) {}

export class ApprovalRequired extends Schema.TaggedError<ApprovalRequired>()('ApprovalRequired', {
  operationId: Schema.String,
  reason: Schema.String,
  by: Schema.String,
  hint,
  /** What a yes would change, when the guard described it: the card shows it, and the yes covers nothing else. */
  change: Schema.optional(ProposedChange),
  /** The operation the approval stands for when it is not the one called: arming a command asks as running it does. */
  covers: Schema.optionalKey(Schema.String),
}) {}

export const resolutionErrorKinds = [
  'UnknownOperation',
  'MissingImpl',
  'ImplConflict',
  'Cycle',
  'DanglingConstraint',
  'ForceBelowFloor',
  'UnknownScope',
  'DuplicateOperation',
  'SetupFailed',
] as const

/**
 * Older peers sent `ForceBelowOrg` before the scope model's generic `forceFloor` renamed it; a wire error from one still
 * decodes (as `ForceBelowFloor`), so a mixed-version federation keeps reporting the same kind.
 */
const decodedResolutionErrorKind = Schema.Literals([...resolutionErrorKinds, 'ForceBelowOrg'] as const).pipe(
  Schema.decodeTo(Schema.Literals(resolutionErrorKinds), {
    decode: SchemaGetter.transform(kind => (kind === 'ForceBelowOrg' ? 'ForceBelowFloor' : kind)),
    encode: SchemaGetter.transform(kind => kind),
  }),
)

export class ResolutionError extends Schema.TaggedError<ResolutionError>()('ResolutionError', {
  operationId: Schema.String,
  kind: decodedResolutionErrorKind,
  involved: Schema.Array(Schema.String),
  message: Schema.String,
  hint,
}) {}

export type ResolutionErrorKind = (typeof resolutionErrorKinds)[number]

/** A `ResolutionError` with the recovery path its kind implies. */
export const resolutionError = (fields: {
  readonly operationId: string
  readonly kind: ResolutionErrorKind
  readonly involved: ReadonlyArray<string>
  readonly message: string
}): ResolutionError => new ResolutionError({ ...fields, hint: resolutionHint(fields.operationId, fields.kind, fields.involved) })

export class InvalidInput extends Schema.TaggedError<InvalidInput>()('InvalidInput', {
  operationId: Schema.String,
  by: Schema.String,
  message: Schema.String,
  /** The argument path of the Schema issue (`['city']`, `['items', '0']`), when the failure points at one. */
  path: Schema.optional(Schema.Array(Schema.String)),
  hint,
}) {}

/** A pinned run asked for behavior this kernel no longer has. Resuming on other behavior is the caller's choice: re-pin. */
export class PlanDrift extends Schema.TaggedError<PlanDrift>()('PlanDrift', {
  expected: Schema.String,
  actual: Schema.String,
  added: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
  hint,
}) {}

/** An operation's own typed failure, encoded with its error Schema, as it crosses a process or language boundary. */
export class OperationFailed extends Schema.TaggedError<OperationFailed>()('OperationFailed', {
  operationId: Schema.String,
  error: Schema.Unknown,
  hint,
}) {}

/**
 * A stream the transport ended for one subscriber, not the operation's own failure: the shared run it followed died
 * (`correlationId` is the id the server logged the cause under), or it fell behind before it received an element it
 * could resume from. An operation the transport shares (`fanout`) declares it in its error Schema, so the subscriber
 * reads it typed, with its recovery, instead of as an undeclared error.
 */
export class StreamStopped extends Schema.TaggedError<StreamStopped>()('StreamStopped', {
  message: Schema.String,
  correlationId: Schema.optional(Schema.String),
  hint: Schema.String,
}) {}

/**
 * Why a generation was refused, in the error itself: a log line, `Cause.pretty` or a host that only forwards `message`
 * still names what failed instead of printing a bare tag. The full list stays in `errors`, each with its own hint.
 */
export const generationRejectedMessage = (errors: ReadonlyArray<ResolutionError>): string => {
  const named = errors.map(each => `${each.kind} ${each.operationId}`)
  const [first, second, third] = named
  const more = named.length > 3 ? `, +${named.length - 3} more` : ''
  return `the plugin generation was rejected: ${[first, second, third].filter(each => each !== undefined).join(', ')}${more}`
}

export class GenerationRejected extends Schema.TaggedError<GenerationRejected>()('GenerationRejected', {
  message: Schema.String,
  errors: Schema.Array(ResolutionError),
  hint,
}) {}

export type InvokeError = OperationDenied | ApprovalRequired | ResolutionError | InvalidInput | PlanDrift

/** Every error an encoded call can return. Transports encode and decode it with this one Schema. */
export const WireError = Schema.Union([OperationDenied, ApprovalRequired, ResolutionError, InvalidInput, PlanDrift, OperationFailed])
export type WireError = typeof WireError.Type
