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

/**
 * How a read knows it returned everything (plan 32 §6.10 R2). Required on a read a scope, `each` or `count` lists: a
 * list that stops silently (a cap, a limit) would otherwise look whole. Paths read from the operation's output.
 */
const Completeness = Schema.Union([
  Schema.TaggedStruct('Always', {}),
  Schema.TaggedStruct('Cursor', { path: Path.annotate({ description: 'Where a further page is named (`next`); any value there means more.' }) }),
  Schema.TaggedStruct('Flag', {
    path: Path.annotate({ description: 'A field that says whether the result is whole (`truncated`).' }),
    equals: Schema.Json.annotate({ description: 'Its value when the result is whole (`false`).' }),
  }),
  Schema.TaggedStruct('Total', {
    items: Path.annotate({ description: 'The returned list.' }),
    total: Path.annotate({ description: 'The count of every item, returned or not.' }),
  }),
  Schema.TaggedStruct('Limit', {
    items: Path.annotate({ description: 'The returned list.' }),
    limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: 'The most the operation returns: that many items may be a cut list.' }),
  }),
]).annotate({ description: 'How the read proves it is whole: `Always`, a `Cursor`, a `Flag`, a `Total` or a `Limit`.' })

/** How old a read's own time may be (plan 32 P6): older, missing or not a time is `unknown`. */
const MaxAge = Schema.Struct({
  at: Path.annotate({ description: 'Where the output says when it was true: epoch milliseconds or an ISO time (`checkedAt`).' }),
  minutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 525_600 })).annotate({ description: 'The oldest that still counts.' }),
}).annotate({ description: 'The read counts only while its own time is at most `minutes` old.' })

const QueryRead = Schema.Struct({
  as: ReadName,
  op: Schema.NonEmptyString.annotate({ description: 'A query operation id (`github.prs`); a mutation or another guard is refused.' }),
  input: Schema.optionalKey(Schema.Json).annotate({ description: 'The operation input. Default `{}`.' }),
  complete: Schema.optionalKey(Completeness),
  maxAge: Schema.optionalKey(MaxAge),
  forEach: Schema.optionalKey(
    Path.annotate({
      description:
        'A dependent read: the list in an earlier read (`plugins.items`) to call the operation once per row of, at most 50; `"$row.<path>"` strings in `input` take the row\'s value. The result is the list of outputs, in row order.',
    }),
  ),
})
/**
 * The thread's newest check receipt (`checks.done`, plan 32 §6.10 R3). Met only on a receipt that passed every required
 * check on the workspace's current revision, at most `maxAgeMinutes` old; a failure is a violation, and a stale receipt,
 * one with no revision to compare or an old one is `unknown`. A guard reads the receipt and never runs the checks.
 */
const ChecksRead = Schema.TaggedStruct('Checks', {
  as: ReadName,
  threadId: Schema.NonEmptyString.annotate({ description: 'The thread whose check receipts are read.' }),
  maxAgeMinutes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_080 })).annotate({ description: 'The oldest receipt that still counts. Default: any age.' }),
  ),
})

/**
 * A pinned read-only command (plan 32 §6.10 R4): `gh`, `jj` or `git` with an argv that starts with a read-only verb, run
 * with no shell, a timeout and a 1 MiB output cap. It runs only once a person approved the exact argv
 * (`guards.approve`); an unapproved or changed command, a failure, a timeout, a cut output or output that does not decode
 * is `unknown`.
 */
const CommandRead = Schema.TaggedStruct('Command', {
  as: ReadName,
  program: Schema.Literals(['gh', 'jj', 'git']).annotate({ description: 'The program: `gh`, `jj` or `git`.' }),
  args: Schema.Array(Schema.String.check(Schema.isMaxLength(500)))
    .check(Schema.isMaxLength(40))
    .annotate({ description: 'The argv after the program, starting with a read-only verb (`pr view 12 --json state`, `log -1`).' }),
  cwd: Schema.String.check(Schema.isPattern(/^\//u), Schema.isMaxLength(1000)).annotate({ description: 'The absolute folder it runs in.' }),
  output: Schema.Literals(['json', 'lines']).annotate({ description: 'Decode stdout as JSON, or as a list of lines.' }),
  complete: Schema.optionalKey(Completeness),
  maxAge: Schema.optionalKey(MaxAge),
  timeoutSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 })).annotate({
      description: 'Seconds before the run is stopped and the read is unknown. Default 30.',
    }),
  ),
})

/**
 * A pinned HTTP GET (plan 32 §6.8 E2): an `https` URL, or `http` to this machine, fetched with no credentials, no
 * redirect, a timeout and a 1 MiB body cap. Like a `Command` read it counts only once a person approved the exact URL
 * (`guards.approve`); an unapproved or changed URL, a status other than 2xx, a timeout, a cut body or a body that does
 * not decode is `unknown`.
 */
const FetchRead = Schema.TaggedStruct('Fetch', {
  as: ReadName,
  url: Schema.String.check(Schema.isPattern(/^https?:\/\//u), Schema.isMaxLength(2000)).annotate({
    description: 'The URL read with GET: `https://…`, or `http://` to localhost, 127.0.0.1 or [::1]. No user or password in it.',
  }),
  output: Schema.Literals(['json', 'lines']).annotate({ description: 'Decode the body as JSON, or as a list of lines.' }),
  complete: Schema.optionalKey(Completeness),
  maxAge: Schema.optionalKey(MaxAge),
  timeoutSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 })).annotate({
      description: 'Seconds before the request is dropped and the read is unknown. Default 30.',
    }),
  ),
})

export const GuardRead = Schema.Union([QueryRead, ChecksRead, CommandRead, FetchRead])
export type GuardRead = typeof GuardRead.Type
export type QueryRead = typeof QueryRead.Type
export type CommandRead = typeof CommandRead.Type
export type FetchRead = typeof FetchRead.Type

const Bound = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const Satisfies = Schema.Union([
  Schema.Literals(['all', 'none', 'any']),
  Schema.Struct({
    atLeast: Schema.optionalKey(Bound.annotate({ description: 'The fewest items that must meet the clauses.' })),
    atMost: Schema.optionalKey(Bound.annotate({ description: 'The most items that may meet the clauses.' })),
  }),
]).annotate({
  description:
    'With `scope`: every item meets the clauses (`all`, default), no item does (`none`), one does (`any`), or a count of them within `{ atLeast, atMost }`.',
})

const EnumValues = Schema.Array(Schema.Json).check(Schema.isMaxLength(100))

/**
 * Every value of an enum field a clause reads, sorted (plan 32 §6.10 R1): the values must be exactly the enum's, each in
 * one list. A value the clauses accept but `violating` names is a contradiction, so the verdict is `unknown`.
 */
const EnumCoverage = Schema.Struct({
  path: Path.annotate({ description: 'The field, as a clause reads it (`item.status`) or in full (`queue.entries[].status`).' }),
  fine: EnumValues.annotate({ description: 'The values that leave the guard holding.' }),
  violating: EnumValues.annotate({ description: 'The values that break it.' }),
})
export type EnumCoverage = typeof EnumCoverage.Type

/** What a guard is: written by hand today (plan 32 C2); compiled from a sentence later (C3). */
export const GuardSpec = Schema.Struct({
  objective: Schema.NonEmptyString.check(Schema.isMaxLength(2000)).annotate({ description: 'What holding this guard means, in words.' }),
  reads: Schema.NonEmptyArray(GuardRead).check(Schema.isMaxLength(maxGuardReads)),
  scope: Schema.optionalKey(Path).annotate({ description: 'A list in the reads (`prs.items`); the clauses then read each element as `item`.' }),
  label: Schema.optionalKey(Path).annotate({ description: 'The path in a scope element that names it in the residual (`title`).' }),
  satisfies: Schema.optionalKey(Satisfies),
  clauses: Schema.NonEmptyArray(Clauses.Clause),
  enumCoverage: Schema.optionalKey(Schema.Array(EnumCoverage).check(Schema.isMaxLength(20))).annotate({
    description: 'For every clause over an enum field of a read: each value of the enum, sorted as fine or violating. Required when such a clause exists.',
  }),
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
    'Store a guard: query operations to read and clauses their results must hold. Refused when a read is not a loaded query operation, a pattern does not compile, or a clause reads an enum field `enumCoverage` does not sort exactly. Returns the guard at revision 1. Runs only when the person asked.',
  input: GuardSpec,
  output: Guard,
  error: Schema.Union([GuardRefused, GuardStorageFailure]),
})

export const guardsRevise = defineOperation({
  id: 'guards.revise',
  kind: 'mutation',
  description:
    'Append a new revision of a guard. `expectedRevision` must be the latest one, else nothing changes and it is refused. Earlier revisions stay readable through `guards.get`. Runs only when the person asked.',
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
    'Evaluate a guard now, with no model: run its reads and hold its clauses. `met`, `unmet` with the residual, or `unknown` when a read failed, a command or fetch read is not approved, returned a further page or lacked a field, an enum changed since the guard was written, or the clauses accept a value `enumCoverage` calls violating.',
  input: Schema.Struct({ id: guardId }),
  output: GuardVerdict,
  error: Schema.Union([GuardNotFound, GuardStorageFailure]),
})

/** What a compile fixture tests (plan 32 G7): a world the guard holds in, one it breaks in, an empty one, an unfinished read. */
export const FixtureKind = Schema.Literals(['positive', 'negative', 'empty', 'incomplete'])
export type FixtureKind = typeof FixtureKind.Type

const Fixture = Schema.Struct({
  kind: FixtureKind,
  why: Schema.String.check(Schema.isMaxLength(300)),
  expect: GuardStatus,
  outputs: Schema.Record(Schema.String, Schema.Json).annotate({ description: 'What each read returns in this world, by its `as`.' }),
})

/** What the compiler model must answer, decoded from its text. */
export const CompileAnswer = Schema.Struct({
  spec: GuardSpec,
  weakenings: Schema.Array(Schema.String.check(Schema.isMaxLength(300))).check(Schema.isMaxLength(20)),
  fixtures: Schema.Array(Fixture).check(Schema.isMaxLength(12)),
})

const FixtureResult = Schema.Struct({
  kind: FixtureKind,
  why: Schema.String,
  expected: GuardStatus,
  /** The verdict the guard reached; null when the fixture could not be evaluated. */
  got: Schema.NullOr(GuardStatus),
  problem: Schema.NullOr(Schema.String),
})

/** How a revision was compiled and whether its fixtures earned trust. A hand-written or revised revision has none. */
export const Compiled = Schema.Struct({
  model: Schema.String,
  trusted: Schema.Boolean,
  /** Where the guard answers a narrower question than the objective, in the compiler's words (plan 32 W9). */
  weakenings: Schema.Array(Schema.String),
  fixtures: Schema.Array(FixtureResult),
  /** Why the guard is not trusted; empty when it is. */
  distrust: Schema.Array(Schema.String),
})
export type Compiled = typeof Compiled.Type

export const guardsCompile = defineOperation({
  id: 'guards.compile',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Compile a sentence into a guard in one model turn, over the query operations named. The spec is refused like `guards.create`; a stored guard is trusted only when it decides the compiler's positive, negative, empty and incomplete fixtures as expected. Spends money: runs only when asked.",
  input: Schema.Struct({
    objective: Schema.NonEmptyString.check(Schema.isMaxLength(2000)).annotate({ description: 'What the guard must mean, in words.' }),
    operations: Schema.NonEmptyArray(Schema.NonEmptyString)
      .check(Schema.isMaxLength(maxGuardReads))
      .annotate({ description: 'The query operations the guard may read; the compiler sees their contracts.' }),
    model: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'The compiler model. Default: the recommended model.' })),
  }),
  output: Schema.Struct({ guard: Guard, ...Compiled.fields }),
  error: Schema.Union([GuardRefused, GuardStorageFailure]),
})

const JudgeVerdict = Schema.Literals(['pass', 'fail'])

const Memo = Schema.Struct({ verdict: JudgeVerdict, reason: Schema.String })

/** What a judge answered beside this revision: agreeing with a met or unmet verdict, or not. `unknown` counts neither. */
const Tally = Schema.Struct({ agree: Schema.Int, disagree: Schema.Int })

const questionHash = Schema.NonEmptyString.check(Schema.isMaxLength(200)).annotate({
  description: 'A hash of what the judge is asked (question, criteria, evidence, model): the memo answers only the same question.',
})

export const guardsConsult = defineOperation({
  id: 'guards.consult',
  kind: 'query',
  description:
    "For a judge in front of a guard (plan 32 G7, G8): evaluate the guard, say whether it is trusted (written by hand, or compiled and its fixtures passed), and recall the judge's answer to the same question at the same evidence. No model.",
  input: Schema.Struct({ id: guardId, questionHash }),
  output: Schema.Struct({ verdict: GuardVerdict, trusted: Schema.Boolean, memo: Schema.NullOr(Memo) }),
  error: Schema.Union([GuardNotFound, GuardStorageFailure]),
})

export const guardsObserve = defineOperation({
  id: 'guards.observe',
  kind: 'mutation',
  description:
    'Journal what a judge answered beside a guard verdict (plan 32 G7, G9): it becomes the memo for that evidence and question, and disagreements with a met or unmet verdict are counted. Returns the tally and a revision proposal once the guard looks wrong. Runs only when a judge has answered.',
  input: Schema.Struct({
    id: guardId,
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    evidenceHash: Schema.NonEmptyString,
    questionHash,
    status: GuardStatus,
    judge: JudgeVerdict,
    reason: Schema.String.check(Schema.isMaxLength(4000)),
  }),
  output: Schema.Struct({ ...Tally.fields, proposal: Schema.NullOr(Schema.String) }),
  error: Schema.Union([GuardNotFound, GuardStorageFailure]),
})

const ClauseHits = Schema.Struct({
  clause: Schema.String.annotate({ description: 'A top-level clause, in words.' }),
  holds: Schema.Int,
  fails: Schema.Int,
  unknown: Schema.Int,
})

export const guardsReview = defineOperation({
  id: 'guards.review',
  kind: 'query',
  description:
    'Show what a guard means before trusting it: its clauses in words, every tested field its read leaves open, the verdict now, how many items each clause holds on, two items that pass and the item whose outcome alone flips the verdict. No model.',
  input: Schema.Struct({ id: guardId, revision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))) }),
  output: Schema.Struct({
    guardId: Schema.String,
    revision: Schema.Int,
    objective: Schema.String,
    /** The scope line, then one line per top-level clause. */
    words: Schema.Array(Schema.String),
    /** Fields a clause tests by value that the read's contract leaves open or does not declare: only the clause decides them. */
    openFields: Schema.Array(Schema.String),
    verdict: GuardVerdict,
    /** Per top-level clause, over the scope's items (or the one read result without a scope). */
    hits: Schema.Array(ClauseHits),
    /** Up to two items the guard accepts, by label. */
    passing: Schema.Array(Schema.String),
    /** The first item whose outcome alone decides the verdict; null when no single item does. */
    boundary: Schema.NullOr(Schema.String),
    /** How this revision was compiled and whether it is trusted; null when it was written by hand or revised. */
    compiled: Schema.NullOr(Compiled),
    /** What the judge answered beside this revision. */
    shadow: Tally,
    /** Why a person should revise this guard (its read contracts changed, or the judge disagreed often); null when none. */
    proposal: Schema.NullOr(Schema.String),
  }),
  error: Schema.Union([GuardNotFound, GuardStorageFailure]),
})

export const guardsApprove = defineOperation({
  id: 'guards.approve',
  kind: 'mutation',
  personOnly: {
    step: 'run `notre guards approve <id> --revision <n>` after reading its commands and URLs',
    undo: 'revise the guard with `notre guards revise <id>`: a new revision runs nothing until it is approved again',
  },
  ownerOnly: true,
  description:
    "Approve the commands and URLs a guard revision reads, so its `Command` and `Fetch` reads count. The permission covers each exact argv, folder, URL and output form: a revision that changes any of them needs permission again, one that changes only clauses keeps it. Refused when the revision runs no command and fetches no URL. Runs only when the person asked, by that person's own call.",
  input: Schema.Struct({
    id: guardId,
    revision: Schema.Int.annotate({ description: 'The revision whose commands and URLs are approved.' }),
  }),
  output: Schema.Struct({
    id: Schema.String,
    revision: Schema.Int,
    commands: Schema.Array(Schema.String).annotate({ description: 'Each approved read: its name, then the argv and folder, or `GET <url>`.' }),
    hash: Schema.String.annotate({ description: 'What the permission covers; a revision with the same commands and URLs has the same hash.' }),
  }),
  error: Schema.Union([GuardNotFound, GuardRefused, GuardStorageFailure]),
})
