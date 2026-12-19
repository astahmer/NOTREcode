import { Clauses } from '@notrecode/kernel/clause'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * A guard is a "done when" a program decides (plan 32 §6.4): it reads query operations, then holds its clauses against
 * what they returned. It never calls a model, so a guard that already holds costs nothing but its reads. A read it could
 * not finish makes the verdict `unknown`, never `met`; a violation it did see is `unmet`, whatever else it missed.
 */

/** Reads a guard may make, so one evaluation stays bounded. */
const maxGuardReads = 8
/** Residual lines a verdict keeps; the rest are counted in the last line. */
export const maxResidual = 20

const Path = Schema.NonEmptyString.check(Schema.isMaxLength(200))

const ReadName = Schema.String.check(Schema.isPattern(/^[a-z][\w]*$/u), Schema.isMaxLength(40)).annotate({
  description: 'The name the clauses read this result under (`prs` → `prs.items.0.title`). `item` is the scope element.',
})

export const GuardRead = Schema.Struct({
  as: ReadName,
  op: Schema.NonEmptyString.annotate({ description: 'A query operation id (`github.prs`); a mutation or another guard is refused.' }),
  input: Schema.optionalKey(Schema.Json).annotate({ description: 'The operation input. Default `{}`.' }),
  cursor: Schema.optionalKey(Path).annotate({
    description: 'Where the result names a further page (`next`); a value there means the read is incomplete, so the guard cannot be met.',
  }),
})
export type GuardRead = typeof GuardRead.Type

const Satisfies = Schema.Literals(['all', 'none', 'any']).annotate({
  description: 'With `scope`: every item meets the clauses (`all`, default), no item does (`none`), or one does (`any`).',
})

/** What a guard is: written by hand today (plan 32 C2); compiled from a sentence later (C3). */
export const GuardSpec = Schema.Struct({
  objective: Schema.NonEmptyString.check(Schema.isMaxLength(2000)).annotate({ description: 'What holding this guard means, in words.' }),
  reads: Schema.NonEmptyArray(GuardRead).check(Schema.isMaxLength(maxGuardReads)),
  scope: Schema.optionalKey(Path).annotate({ description: 'A list in the reads (`prs.items`); the clauses then read each element as `item`.' }),
  label: Schema.optionalKey(Path).annotate({ description: 'The path in a scope element that names it in the residual (`title`).' }),
  satisfies: Schema.optionalKey(Satisfies),
  clauses: Schema.NonEmptyArray(Clauses.Clause),
})
export type GuardSpec = typeof GuardSpec.Type

export const Guard = Schema.Struct({
  ...GuardSpec.fields,
  id: Schema.String,
  /** 1 at create; each `guards.revise` appends the next. Old revisions stay readable. */
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  createdAt: Schema.Int,
})
export type Guard = typeof Guard.Type

export const GuardStatus = Schema.Literals(['met', 'unmet', 'unknown'])
export type GuardStatus = typeof GuardStatus.Type

const GuardVerdict = Schema.Struct({
  guardId: Schema.String,
  revision: Schema.Int,
  status: GuardStatus,
  /** What does not hold: the offending items, or the failed clause. Empty when met. */
  residual: Schema.Array(Schema.String),
  /** What could not be read or decided: an unfinished or failed read, a missing field. */
  unresolved: Schema.Array(Schema.String),
  /** A content hash of every read result, so two verdicts over the same evidence are recognisably the same. */
  evidenceHash: Schema.String,
  /** The evaluation time, also what `olderThan` measures from. */
  evaluatedAt: Schema.Int,
}).annotate({ identifier: 'GuardVerdict' })

export class GuardNotFound extends Schema.TaggedError<GuardNotFound>()('GuardNotFound', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class GuardRefused extends Schema.TaggedError<GuardRefused>()('GuardRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class GuardStorageFailure extends Schema.TaggedError<GuardStorageFailure>()('GuardStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const guardId = Schema.NonEmptyString.annotate({ description: 'The guard id, as `notre guards list` prints it.' })

export const guardsCreate = defineOperation({
  id: 'guards.create',
  kind: 'mutation',
  description:
    'Store a guard: query operations to read and clauses their results must hold. Refused when a read is not a loaded query operation or a pattern does not compile. Returns the guard at revision 1.',
  input: GuardSpec,
  output: Guard,
  error: Schema.Union([GuardRefused, GuardStorageFailure]),
})

export const guardsRevise = defineOperation({
  id: 'guards.revise',
  kind: 'mutation',
  description:
    'Append a new revision of a guard. `expectedRevision` must be the latest one, else nothing changes and it is refused. Earlier revisions stay readable through `guards.get`.',
  input: Schema.Struct({
    ...GuardSpec.fields,
    id: guardId,
    expectedRevision: Schema.Int.annotate({ description: 'The revision this change is based on; refused unless it is still the latest.' }),
  }),
  output: Guard,
  error: Schema.Union([GuardNotFound, GuardRefused, GuardStorageFailure]),
})

export const guardsGet = defineOperation({
  id: 'guards.get',
  kind: 'query',
  description: 'One guard: its latest revision, or `revision`.',
  input: Schema.Struct({
    id: guardId,
    revision: Schema.optionalKey(Schema.Int.annotate({ description: 'An earlier revision to read; omitted reads the latest.' })),
  }),
  output: Guard,
  error: Schema.Union([GuardNotFound, GuardStorageFailure]),
})

export const guardsList = defineOperation({
  id: 'guards.list',
  kind: 'query',
  description: 'Every guard at its latest revision, newest first.',
  input: Schema.Struct({}),
  output: Schema.Struct({ guards: Schema.Array(Guard) }),
  error: GuardStorageFailure,
})

export const guardsEval = defineOperation({
  id: 'guards.eval',
  kind: 'query',
  description:
    'Evaluate a guard now, with no model: run its reads and hold its clauses. `met`, `unmet` with the residual, or `unknown` when a read failed, returned a further page or lacked a field.',
  input: Schema.Struct({ id: guardId }),
  output: GuardVerdict,
  error: Schema.Union([GuardNotFound, GuardStorageFailure]),
})
