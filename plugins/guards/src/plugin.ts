import { Clauses } from '@notrecode/kernel/clause'
import { readClauses } from '@notrecode/kernel/clause-reader'
import { Codecs } from '@notrecode/kernel/codecs'
import { contribute } from '@notrecode/kernel/contribution'
import { ContentHash } from '@notrecode/kernel/hash'
import type { WireError } from '@notrecode/kernel/errors'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { modelsInvoke, modelsRecommend } from '@notrecode/models/contracts'
import { migrate } from '@notrecode/storage'
import { Clock, Effect, Option, Record, Result, Schema, Stream } from 'effect'
import { HttpClient } from 'effect/http'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { Compile } from './compile.ts'
import { Command } from './command.ts'
import { Fetch } from './fetch.ts'
import {
  type CommandRead,
  type CompileAnswer,
  type FetchRead,
  type Guard,
  GuardNotFound,
  GuardRefused,
  type GuardRead,
  GuardStorageFailure,
  type QueryRead,
  type GuardSpec,
  guardsApprove,
  guardsConsult,
  guardsCompile,
  guardsCreate,
  guardsEval,
  guardsGet,
  guardsList,
  guardsObserve,
  guardsReview,
  guardsRevise,
} from './contracts.ts'
import { Coverage, type OutputSchemas } from './coverage.ts'
import { decide, evaluatorVersion, itemReview, type ReadResult } from './evaluate.ts'
import { guardExposures } from './exposures.ts'
import { Review } from './review.ts'
import { makeStore, migrations } from './store.ts'

type Json = typeof Schema.Json.Type

const refused = (message: string, hint: string) => new GuardRefused({ message, hint })

/** A read a person approves before it counts: a command it runs or a URL it fetches. */
type PinnedRead = CommandRead | FetchRead

/** What a read invokes: a `Checks` read is `checks.done` for its thread, always whole; a pinned read invokes nothing. */
const queryOf = (read: Exclude<GuardRead, PinnedRead>): QueryRead =>
  'op' in read ? read : { as: read.as, op: 'checks.done', input: { threadId: read.threadId }, complete: { _tag: 'Always' } }

const isPinned = (read: GuardRead): read is PinnedRead => '_tag' in read && (read._tag === 'Command' || read._tag === 'Fetch')

const queriesOf = (reads: ReadonlyArray<GuardRead>) => reads.flatMap(read => (isPinned(read) ? [] : [queryOf(read)]))

const pinnedOf = (reads: ReadonlyArray<GuardRead>) => reads.filter(isPinned)

const shownOf = (read: PinnedRead) => (read._tag === 'Command' ? Command.shown(read) : Fetch.shown(read))

const pinnedProblem = (read: PinnedRead) => (read._tag === 'Command' ? Command.problem(read) : Fetch.problem(read))

/**
 * What an approval covers: every command read's argv, directory and output form, and every fetch read's URL and output
 * form, in order. A guard with commands alone keeps the hash it had before fetch reads existed.
 */
const pinnedFingerprint = (reads: ReadonlyArray<PinnedRead>) =>
  ContentHash.long(
    JSON.stringify(
      reads.map(read =>
        read._tag === 'Command'
          ? { program: read.program, args: read.args, cwd: read.cwd, output: read.output }
          : { url: read.url, output: read.output },
      ),
    ),
  )

/** Why a read cannot be one, or null: a guard reads loaded query operations only, and never another guard. */

const readProblem = Effect.fn('guard read check')(function* (kernel: KernelShape, read: QueryRead) {
  if (read.as === 'item') return `${read.as}: \`item\` names the scope element; read under another name`
  if (read.op.startsWith('guards.')) return `${read.as}: a guard cannot read another guard (${read.op})`
  const operation = yield* Effect.option(kernel.operation(read.op))
  if (Option.isNone(operation)) return `${read.as}: ${read.op} is not a loaded operation`

  return operation.value.kind === 'query' ? null : `${read.as}: ${read.op} is a ${operation.value.kind}, and a guard reads only query operations`
})

/** Every read's output contract as JSON Schema, as the operations declare it now. */
const outputSchemas = Effect.fn('guard output schemas')(function* (kernel: KernelShape, reads: ReadonlyArray<GuardRead>) {
  const found = yield* Effect.forEach(queriesOf(reads), read =>
    Effect.map(Effect.option(kernel.operation(read.op)), operation => ({
      read,
      document: Option.isSome(operation) ? Coverage.outputDocument({ output: operation.value.output, perRow: read.forEach !== undefined }) : undefined,
    })),
  )
  const schemas: OutputSchemas = new Map(
    found.flatMap((entry): ReadonlyArray<[string, { readonly op: string; readonly document: Json }]> =>
      entry.document === undefined ? [] : [[entry.read.as, { op: entry.read.op, document: entry.document }]],
    ),
  )

  return schemas
})

/** The spec, refused before it is stored when a read, a pattern or an enum coverage could never evaluate. */
const validate = Effect.fn('guard validate')(function* (spec: GuardSpec) {
  const kernel = yield* Kernel
  const names = spec.reads.map(read => read.as)
  const repeated = names.find((name, index) => names.indexOf(name) !== index)
  if (repeated !== undefined) return yield* refused(`two reads are named ${repeated}`, 'Give every read its own `as`.')
  const unfinished = Review.hygiene(spec)
  if (unfinished.length > 0)
    return yield* refused(
      unfinished.join('; '),
      'Fill every `<PLACEHOLDER>` with the value the objective names, and start each clause path with a read name, or `item` under a scope.',
    )
  const listed = listedReads(spec)
  const dependent = spec.reads.flatMap((read, index) => dependencyProblem({ reads: spec.reads, read, index }) ?? [])
  if (dependent.length > 0)
    return yield* refused(dependent.join('; '), 'Iterate a list in a read listed before it that is not itself a dependent read: `forEach: "plugins.items"`.')
  const undeclared = spec.reads
    .filter(read => ('op' in read || isPinned(read)) && read.complete === undefined && listed.has(read.as) && !isDependent(read))
    .map(read => `${read.as}: a guard lists ${listed.get(read.as)}, so the read must declare \`complete\``)
  if (undeclared.length > 0)
    return yield* refused(undeclared.join('; '), 'Say how the read knows it returned everything: `Always`, a `Cursor`, a `Flag`, a `Total` or a `Limit`.')
  const unsafe = pinnedOf(spec.reads).flatMap(read => pinnedProblem(read) ?? [])
  if (unsafe.length > 0)
    return yield* refused(
      unsafe.join('; '),
      'Run a read-only verb first (`git log`, `jj log`, `gh pr view`, `gh api` with GET), with no global options; fetch an `https` URL with no user or password in it.',
    )
  const problems = (yield* Effect.forEach(queriesOf(spec.reads), read => readProblem(kernel, read))).filter(problem => problem !== null)
  if (problems.length > 0) return yield* refused(problems.join('; '), 'Read a loaded query operation: `notre operations` lists them with their kind.')
  const { refused: pattern } = yield* readClauses(spec.clauses)
  if (pattern !== null) return yield* refused(`${pattern.path}: ${pattern.message}`, pattern.hint)
  const coverage = Coverage.problems({ spec, schemas: yield* outputSchemas(kernel, spec.reads) })
  if (coverage.length > 0)
    return yield* refused(coverage.join('; '), 'Sort every value of each enum field a clause reads in `enumCoverage`, once, as `fine` or `violating`.')

  return spec
})

const isDependent = (read: GuardRead) => 'op' in read && read.forEach !== undefined

const readNameOf = (path: string) => path.split('.')[0] ?? path

/** Why a dependent read's rows cannot be read, or null: they come from an earlier read that is not itself dependent. */
const dependencyProblem = (input: { readonly reads: ReadonlyArray<GuardRead>; readonly read: GuardRead; readonly index: number }) => {
  if (!('op' in input.read) || input.read.forEach === undefined) return null
  const source = readNameOf(input.read.forEach)
  const at = input.reads.findIndex(read => read.as === source)
  if (at === -1) return `${input.read.as}: forEach ${input.read.forEach} names no read`
  if (at >= input.index) return `${input.read.as}: forEach ${input.read.forEach} reads ${source}, which comes after it`
  const from = input.reads[at]

  return from !== undefined && isDependent(from) ? `${input.read.as}: forEach ${input.read.forEach} reads ${source}, itself a dependent read` : null
}

/** The read names a scope, `each`, `count` or `forEach` lists from: those reads must declare how they know they are whole. */
const listedReads = (spec: GuardSpec) => {
  const lists = [
    ...spec.reads.flatMap(read => ('op' in read && read.forEach !== undefined ? [read.forEach] : [])),
    ...(spec.scope === undefined ? [] : [spec.scope]),
    ...spec.clauses.flatMap(clause => {
      if ('each' in clause) return [clause.each]
      return 'count' in clause ? [clause.count] : []
    }),
  ]

  return new Map(lists.map(list => (list.startsWith('item.') && spec.scope !== undefined ? spec.scope : list)).map(list => [readNameOf(list), list]))
}

const counted = (value: Json | undefined) => (Array.isArray(value) ? value.length : undefined)

/** Why a read's own declaration says it is not whole, or null when it is. A field it names that is missing proves nothing. */
const partialOf = (complete: QueryRead['complete'], output: Json): string | null => {
  if (complete === undefined || complete._tag === 'Always') return null
  if (complete._tag === 'Cursor') {
    const next = Clauses.readPath(output, complete.path)
    return next === undefined || next === null ? null : 'returned a further page'
  }
  if (complete._tag === 'Flag') {
    const flag = Clauses.readPath(output, complete.path)
    return JSON.stringify(flag) === JSON.stringify(complete.equals)
      ? null
      : `has ${complete.path} = ${JSON.stringify(flag) ?? 'missing'}, not ${JSON.stringify(complete.equals)}`
  }
  const items = counted(Clauses.readPath(output, complete.items))
  if (items === undefined) return `has no list at ${complete.items}`
  if (complete._tag === 'Limit') return items < complete.limit ? null : `returned ${items} items, the limit, so the list may be cut`
  const total = Clauses.readPath(output, complete.total)
  if (typeof total !== 'number') return `has no count at ${complete.total}`

  return items >= total ? null : `returned ${items} of ${total} items`
}

/** Why a read's own time is too old to count, or null; a time it does not have proves nothing. */
const ageOf = (input: { readonly maxAge: QueryRead['maxAge']; readonly output: Json; readonly now: number }): string | null => {
  if (input.maxAge === undefined) return null
  const value = Clauses.readPath(input.output, input.maxAge.at)
  const time = typeof value === 'string' ? Date.parse(value) : value
  if (typeof time !== 'number' || !Number.isFinite(time)) return `has no time at ${input.maxAge.at}`
  const minutes = Math.floor((input.now - time) / 60_000)

  return minutes > input.maxAge.minutes ? `is ${minutes} minutes old, more than ${input.maxAge.minutes}` : null
}

/** Every reason a query or command output is not whole or not fresh, or null. */
const shortOf = (input: { readonly read: QueryRead | PinnedRead; readonly output: Json; readonly now: number }) => {
  const reasons = [partialOf(input.read.complete, input.output), ageOf({ maxAge: input.read.maxAge, output: input.output, now: input.now })].filter(
    reason => reason !== null,
  )

  return reasons.length > 0 ? reasons.join('; ') : null
}

const Receipt = Schema.Struct({
  done: Schema.Boolean,
  freshness: Schema.String,
  reason: Schema.String,
  run: Schema.NullOr(Schema.Struct({ startedAt: Schema.Finite })),
})
const decodeReceipt = Schema.decodeUnknownOption(Receipt)

/** A `Checks` read's receipt: a failure on the current revision is a violation; anything it cannot prove is partial. */
const receiptOf = (input: { readonly read: GuardRead; readonly output: Json; readonly now: number }) => {
  if ('op' in input.read || isPinned(input.read))
    return { partial: shortOf({ read: input.read, output: input.output, now: input.now }), violation: null }
  const decoded = decodeReceipt(input.output)
  if (Option.isNone(decoded)) return { partial: 'receipt does not decode as a check verdict', violation: null }
  const receipt = decoded.value
  if (receipt.run === null) return { partial: `has no receipt: ${receipt.reason}`, violation: null }
  if (receipt.freshness !== 'current') return { partial: `receipt is ${receipt.freshness} for the workspace revision: ${receipt.reason}`, violation: null }
  if (!receipt.done) return { partial: null, violation: `${input.read.as}: the checks did not pass: ${receipt.reason}` }
  const maxAge = input.read.maxAgeMinutes
  const old = maxAge !== undefined && input.now - receipt.run.startedAt > maxAge * 60_000

  return { partial: old ? `receipt is older than ${maxAge} minutes` : null, violation: null }
}

type Runner = {
  readonly spawner: Option.Option<ChildProcessSpawner.ChildProcessSpawner['Service']>
  readonly http: Option.Option<HttpClient.HttpClient>
  readonly approved: boolean
}

/** A `Command` read: checked again and run only when approved; anything short of decoded output is `Failed`. */
const runCommand = Effect.fn('guard command read')(function* (read: CommandRead, runner: Runner) {
  const failed = (reason: string) => ({ _tag: 'Failed', as: read.as, op: Command.shown(read), reason }) satisfies ReadResult
  const problem = Command.problem(read)
  if (problem !== null) return failed(problem)
  if (!runner.approved) return failed(`not approved: a person runs \`notre guards approve <id> --revision <n>\` after reading the command`)
  if (Option.isNone(runner.spawner)) return failed('no process runner is loaded')
  const output = yield* Command.run(read).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, runner.spawner.value))
  if (Result.isFailure(output)) return failed(output.failure)

  return {
    _tag: 'Read',
    as: read.as,
    op: Command.shown(read),
    output: output.success,
    partial: shortOf({ read, output: output.success, now: yield* Clock.currentTimeMillis }),
    violation: null,
  } satisfies ReadResult
})

/** A `Fetch` read: checked again and fetched only when approved; anything short of a decoded 2xx body is `Failed`. */
const runFetch = Effect.fn('guard fetch read')(function* (read: FetchRead, runner: Runner) {
  const failed = (reason: string) => ({ _tag: 'Failed', as: read.as, op: Fetch.shown(read), reason }) satisfies ReadResult
  const problem = Fetch.problem(read)
  if (problem !== null) return failed(problem)
  if (!runner.approved) return failed(`not approved: a person runs \`notre guards approve <id> --revision <n>\` after reading the URL`)
  if (Option.isNone(runner.http)) return failed('no HTTP client is loaded')
  const output = yield* Fetch.run(read, runner.http.value)
  if (Result.isFailure(output)) return failed(output.failure)

  return {
    _tag: 'Read',
    as: read.as,
    op: Fetch.shown(read),
    output: output.success,
    partial: shortOf({ read, output: output.success, now: yield* Clock.currentTimeMillis }),
    violation: null,
  } satisfies ReadResult
})

const failureOf = (error: WireError) => (error._tag === 'OperationFailed' ? `${error._tag}: ${JSON.stringify(error.error)}` : `${error._tag}: ${error.message}`)

const invoke = (input: { readonly kernel: KernelShape; readonly op: string; readonly input: Json }) =>
  Effect.result(input.kernel.invokeEncoded(input.op, input.input)).pipe(Effect.map(Result.mapError(failureOf)))

/** Rows a dependent read calls its operation for, at most: one guard evaluation stays bounded. */
const maxRows = 50

/** The `"$row.<path>"` strings in an input, as the paths they read from the row. */
const rowPaths = (value: Json): ReadonlyArray<string> => {
  if (typeof value === 'string') return value.startsWith('$row.') ? [value.slice('$row.'.length)] : []
  if (Array.isArray(value)) return value.flatMap(rowPaths)
  if (Coverage.isObject(value)) return Object.values(value).flatMap(rowPaths)

  return []
}

const bindRow = (value: Json, row: Json): Json => {
  if (typeof value === 'string') {
    if (value === '$row') return row
    return value.startsWith('$row.') ? (Clauses.readPath(row, value.slice('$row.'.length)) ?? null) : value
  }
  if (Array.isArray(value)) return value.map(each => bindRow(each, row))
  if (Coverage.isObject(value)) return Record.map(value, each => bindRow(each, row))

  return value
}

/** A dependent read: the operation once per row of an earlier read, its result the outputs in row order. */
const runDependent = Effect.fn('guard dependent read')(function* (input: {
  readonly kernel: KernelShape
  readonly read: QueryRead
  readonly forEach: string
  readonly earlier: ReadonlyArray<ReadResult>
}) {
  const read = input.read
  const failed = (reason: string) => ({ _tag: 'Failed', as: read.as, op: read.op, reason }) satisfies ReadResult
  const problem = yield* readProblem(input.kernel, read)
  if (problem !== null) return failed(problem)
  const name = readNameOf(input.forEach)
  const source = input.earlier.find(earlier => earlier.as === name)
  if (source === undefined || source._tag === 'Failed') return failed(`its rows come from ${name}, which has no result`)
  const rows = Clauses.readPath({ [name]: source.output }, input.forEach)
  if (!Array.isArray(rows)) return failed(`${input.forEach} is not a list`)
  if (rows.length > maxRows) return failed(`${input.forEach} has ${rows.length} rows, more than ${maxRows}`)
  const template = read.input ?? {}
  const answers = yield* Effect.forEach(
    rows,
    (row: Json, index) => {
      const missing = rowPaths(template).find(path => Clauses.readPath(row, path) === undefined)
      if (missing !== undefined) return Effect.succeed(Result.fail(`row ${index} has no ${missing}`))

      return Effect.map(
        invoke({ kernel: input.kernel, op: read.op, input: bindRow(template, row) }),
        Result.mapError(reason => `row ${index}: ${reason}`),
      )
    },
    { concurrency: 4 },
  )
  const failure = answers.find(Result.isFailure)
  if (failure !== undefined) return failed(failure.failure)
  const outputs = answers.flatMap(answer => (Result.isSuccess(answer) ? [answer.success] : []))
  const now = yield* Clock.currentTimeMillis
  const short = outputs.flatMap((output, index) => {
    const reason = shortOf({ read, output, now })
    return reason === null ? [] : [`row ${index} ${reason}`]
  })

  return { _tag: 'Read', as: read.as, op: read.op, output: outputs, partial: short.length > 0 ? short.join('; ') : null, violation: null } satisfies ReadResult
})

/** One read. The operation is checked again, since a plugin may have unloaded or changed since the guard was stored. */
const runRead = Effect.fn('guard read')(function* (input: {
  readonly kernel: KernelShape
  readonly read: GuardRead
  readonly runner: Runner
  readonly earlier: ReadonlyArray<ReadResult>
}) {
  const guardRead = input.read
  if (isPinned(guardRead)) return yield* (guardRead._tag === 'Command' ? runCommand(guardRead, input.runner) : runFetch(guardRead, input.runner))
  if ('op' in guardRead && guardRead.forEach !== undefined)
    return yield* runDependent({ kernel: input.kernel, read: guardRead, forEach: guardRead.forEach, earlier: input.earlier })
  const read = queryOf(guardRead)
  const problem = yield* readProblem(input.kernel, read)
  if (problem !== null) return { _tag: 'Failed', as: read.as, op: read.op, reason: problem } satisfies ReadResult
  const result = yield* invoke({ kernel: input.kernel, op: read.op, input: read.input ?? {} })
  if (Result.isFailure(result)) return { _tag: 'Failed', as: read.as, op: read.op, reason: result.failure } satisfies ReadResult
  const judged = receiptOf({ read: guardRead, output: result.success, now: yield* Clock.currentTimeMillis })

  return { _tag: 'Read', as: read.as, op: read.op, output: result.success, ...judged } satisfies ReadResult
})

/** A compile fixture's output for one read, judged as an evaluation judges a live one. */
const fixtureRead = (input: { readonly read: GuardRead; readonly output: Json | undefined; readonly now: number }): ReadResult => {
  const read = input.read
  const op = isPinned(read) ? shownOf(read) : queryOf(read).op
  if (input.output === undefined) return { _tag: 'Failed', as: read.as, op, reason: 'the fixture gives this read no output' }
  if (!('op' in read) || read.forEach === undefined)
    return { _tag: 'Read', as: read.as, op, output: input.output, ...receiptOf({ read, output: input.output, now: input.now }) }
  const rows = input.output
  if (!Array.isArray(rows)) return { _tag: 'Failed', as: read.as, op, reason: 'a dependent read returns the list of its outputs' }
  const short = rows.flatMap((row: Json, index) => {
    const reason = shortOf({ read, output: row, now: input.now })
    return reason === null ? [] : [`row ${index} ${reason}`]
  })

  return { _tag: 'Read', as: read.as, op, output: rows, partial: short.length > 0 ? short.join('; ') : null, violation: null }
}

/** Why a fixture output is not one the operation could return, or null: a world the operation cannot produce proves nothing. */
const contractProblem = Effect.fn('guard fixture contract')(function* (input: {
  readonly kernel: KernelShape
  readonly read: GuardRead
  readonly output: Json | undefined
}) {
  if (isPinned(input.read) || input.output === undefined) return null
  const query = queryOf(input.read)
  const operation = yield* Effect.option(input.kernel.operation(query.op))
  if (Option.isNone(operation)) return null
  const decodes = Schema.decodeUnknownOption(Codecs.json(operation.value.output))
  const rows: ReadonlyArray<Json> = query.forEach !== undefined && Array.isArray(input.output) ? input.output : [input.output]

  return rows.every(row => Option.isSome(decodes(row))) ? null : `${query.as} is not an output ${query.op} can return`
})

/** One compile fixture: the guard's verdict on it, or why it could not be evaluated. */
const judgeFixture = Effect.fn('guard fixture')(function* (input: {
  readonly kernel: KernelShape
  readonly guard: Guard
  readonly fixture: (typeof CompileAnswer.Type)['fixtures'][number]
  readonly now: number
}) {
  const fixture = input.fixture
  const outputOf = (read: GuardRead) => (Object.hasOwn(fixture.outputs, read.as) ? fixture.outputs[read.as] : undefined)
  const base = { kind: fixture.kind, why: fixture.why, expected: fixture.expect }
  const problems = (yield* Effect.forEach(input.guard.reads, read => contractProblem({ kernel: input.kernel, read, output: outputOf(read) }))).filter(
    problem => problem !== null,
  )
  if (problems.length > 0) return { ...base, got: null, problem: problems.join('; ') }
  const reads = input.guard.reads.map(read => fixtureRead({ read, output: outputOf(read), now: input.now }))

  const clauses = yield* readClauses(input.guard.clauses)

  return { ...base, got: decide({ guard: input.guard, clauses, reads, drift: [], now: input.now }).status, problem: null }
})

/** An operation the compiler may read: loaded, a query, not a guard. */
const compileOperation = Effect.fn('guard compile operation')(function* (kernel: KernelShape, id: string) {
  const hint = 'Name loaded query operations: `notre operations` lists them with their kind.'
  if (id.startsWith('guards.')) return yield* refused(`a guard cannot read another guard (${id})`, hint)
  const operation = yield* Effect.option(kernel.operation(id))
  if (Option.isNone(operation)) return yield* refused(`${id} is not a loaded operation`, hint)
  if (operation.value.kind !== 'query') return yield* refused(`${id} is a ${operation.value.kind}, and a guard reads only query operations`, hint)

  return { id, description: operation.value.description ?? '', input: operation.value.input, output: operation.value.output }
})

const compilerModel = Effect.fn('guard compiler model')(function* (kernel: KernelShape, requested: string | undefined) {
  if (requested !== undefined) return requested
  const recommendation = yield* kernel
    .invoke(modelsRecommend, {})
    .pipe(Effect.mapError(error => refused(`no model could be recommended: ${error._tag}`, 'Name the compiler with `model`.')))
  if (!recommendation.usable || recommendation.recommended === null)
    return yield* refused('no model can compile a guard on this installation', `Name one with \`model\`. ${recommendation.reason}`)

  return recommendation.recommended
})

/** Three judge answers against a met or unmet verdict are a pattern, not noise. */
const disagreementsToRevise = 3

/** Why a person should revise this revision, or null: its read contracts drifted, or the judge disagreed often. */
const proposalOf = (input: { readonly guard: Guard; readonly drift: ReadonlyArray<string>; readonly disagree: number }) => {
  if (input.drift.length > 0) return `the read contracts changed since r${input.guard.revision}: ${input.drift.join('; ')}; revise the guard`
  if (input.disagree >= disagreementsToRevise) return `${input.disagree} judge disagreements on r${input.guard.revision}: revise the guard or compile it again`

  return null
}

/** Guards over SQLite (plan 32 §6.4 C2): stored by hand, revised as immutable revisions, evaluated without a model. */
export const guardsPlugin = () =>
  definePlugin({
    id: 'guards',
    version: '0.1.0',
    operations: [guardsCreate, guardsCompile, guardsRevise, guardsGet, guardsList, guardsEval, guardsReview, guardsApprove, guardsConsult, guardsObserve],
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)
      const http = yield* Effect.serviceOption(HttpClient.HttpClient)
      yield* migrate({ plugin: 'guards', migrations })
      const store = makeStore(sql)
      const found = (input: { readonly id: string; readonly revision?: number | undefined }) =>
        Effect.flatMap(
          store.get(input),
          Option.match({
            onNone: () =>
              Effect.fail(
                new GuardNotFound({
                  message: input.revision === undefined ? `no guard ${input.id}` : `guard ${input.id} has no revision ${input.revision}`,
                  hint: '`notre guards list` prints every guard with its latest revision.',
                }),
              ),
            onSome: (guard: Guard) => Effect.succeed(guard),
          }),
        )

      const evaluate = Effect.fn('guard evaluate')(function* (guard: Guard) {
        const kernel = yield* Kernel
        const pinned = pinnedOf(guard.reads)
        const approved = pinned.length > 0 && (yield* store.approved({ id: guard.id, hash: pinnedFingerprint(pinned) }))
        const runner = { spawner, http, approved }
        const earlier = yield* Effect.forEach(
          guard.reads.filter(read => !isDependent(read)),
          read => runRead({ kernel, read, runner, earlier: [] }),
          { concurrency: 4 },
        )
        const dependent = yield* Effect.forEach(guard.reads.filter(isDependent), read => runRead({ kernel, read, runner, earlier }), { concurrency: 4 })
        const reads = [...earlier, ...dependent]
        const schemas = yield* outputSchemas(kernel, guard.reads)
        const drift = Coverage.problems({ spec: guard, schemas })
        const now = yield* Clock.currentTimeMillis

        const clauses = yield* readClauses(guard.clauses)

        return { reads, clauses, schemas, drift, verdict: decide({ guard, clauses, reads, drift, now }) }
      })

      const proposal = Effect.fn('guard proposal')(function* (guard: Guard, drift: ReadonlyArray<string>) {
        const shadow = yield* store.tally({ id: guard.id, revision: guard.revision })

        return { shadow, proposal: proposalOf({ guard, drift, disagree: shadow.disagree }) }
      })

      return [
        whenLoaded(exposeTools({ name: 'guards-catalog', defaults: true, entries: guardExposures })),
        contribute(guardsCreate).impl({
          name: 'sqlite',
          strength: 'default',
          run: Effect.fn('guard create')(function* (input) {
            const spec = yield* validate(input)
            const at = yield* Clock.currentTimeMillis

            return yield* store.append({ id: WallClock.randomId(), revision: 1, spec, at })
          }),
        }),
        contribute(guardsRevise).impl({
          name: 'sqlite',
          strength: 'default',
          run: Effect.fn('guard revise')(function* (input) {
            const latest = yield* found({ id: input.id })
            if (latest.revision !== input.expectedRevision)
              return yield* refused(
                `guard ${input.id} is at revision ${latest.revision}, not ${input.expectedRevision}`,
                'Read it again with `guards.get` and revise from the latest revision.',
              )
            const { id, expectedRevision: _expected, ...spec } = input
            const at = yield* Clock.currentTimeMillis

            return yield* store.append({ id, revision: latest.revision + 1, spec: yield* validate(spec), at })
          }),
        }),
        contribute(guardsGet).impl({ name: 'sqlite', strength: 'default', run: input => found(input) }),
        contribute(guardsList).impl({ name: 'sqlite', strength: 'default', run: () => Effect.map(store.list, guards => ({ guards })) }),
        contribute(guardsEval).impl({
          name: 'sqlite',
          strength: 'default',
          run: Effect.fn('guard eval')(function* (input) {
            const evaluated = yield* evaluate(yield* found({ id: input.id }))

            return evaluated.verdict
          }),
        }),
        contribute(guardsReview).impl({
          name: 'sqlite',
          strength: 'default',
          run: Effect.fn('guard review')(function* (input) {
            const guard = yield* found(input)
            const evaluated = yield* evaluate(guard)
            const clauseWords = guard.clauses.map(Review.clauseWords)

            return {
              guardId: guard.id,
              revision: guard.revision,
              objective: guard.objective,
              words: Review.words(guard),
              openFields: Coverage.openFields({ spec: guard, schemas: evaluated.schemas }),
              verdict: evaluated.verdict,
              ...itemReview({ guard, clauses: evaluated.clauses, reads: evaluated.reads, now: evaluated.verdict.evaluatedAt, clauseWords }),
              compiled: yield* store.compiledOf({ id: guard.id, revision: guard.revision }),
              ...(yield* proposal(guard, evaluated.drift)),
            }
          }),
        }),
        contribute(guardsCompile).impl({
          name: 'sqlite',
          strength: 'default',
          run: Effect.fn('guard compile')(function* (input) {
            const kernel = yield* Kernel
            const operations = yield* Effect.forEach(input.operations, id => compileOperation(kernel, id))
            const model = yield* compilerModel(kernel, input.model)
            const parts = yield* kernel
              .stream(modelsInvoke, {
                model,
                system: Compile.system,
                messages: [{ role: 'user', content: Compile.prompt({ objective: input.objective, operations }) }],
                maxOutputTokens: 8_000,
              })
              .pipe(
                Stream.runCollect,
                Effect.mapError(error => refused(`the compiler ${model} failed: ${error._tag}`, 'Retry, or name another model with `model`.')),
              )
            const answer = Compile.readAnswer(parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''))
            if (Result.isFailure(answer))
              return yield* refused(`the compiler's answer is not a guard: ${answer.failure}`, 'Compile again, or write the guard with `guards.create`.')
            const spec = yield* validate({ ...answer.success.spec, objective: input.objective })
            const at = yield* Clock.currentTimeMillis
            const id = WallClock.randomId()
            const judged = yield* Effect.forEach(answer.success.fixtures, fixture =>
              judgeFixture({ kernel, guard: { ...spec, id, revision: 1, createdAt: at }, fixture, now: at }),
            )
            const distrust = Compile.distrustOf(judged)
            const compiled = { model, trusted: distrust.length === 0, weakenings: answer.success.weakenings, fixtures: judged, distrust }
            const guard = yield* store.append({ id, revision: 1, spec, at }).pipe(
              Effect.tap(stored => store.recordCompiled({ id: stored.id, revision: stored.revision, compiled })),
              sql.withTransaction,
              Effect.catchTag('SqlError', error =>
                Effect.fail(new GuardStorageFailure({ message: `the compiled guard could not be stored: ${error.message}`, hint: 'Retry the compile.' })),
              ),
            )

            return { guard, ...compiled }
          }),
        }),
        contribute(guardsConsult).impl({
          name: 'sqlite',
          strength: 'default',
          run: Effect.fn('guard consult')(function* (input) {
            const guard = yield* found({ id: input.id })
            const evaluated = yield* evaluate(guard)
            const compiled = yield* store.compiledOf({ id: guard.id, revision: guard.revision })
            const memo = yield* store.memo({
              id: guard.id,
              revision: guard.revision,
              evaluator: evaluatorVersion,
              evidenceHash: evaluated.verdict.evidenceHash,
              questionHash: input.questionHash,
            })

            return { verdict: evaluated.verdict, trusted: compiled === null || compiled.trusted, memo }
          }),
        }),
        contribute(guardsObserve).impl({
          name: 'sqlite',
          strength: 'default',
          run: Effect.fn('guard observe')(function* (input) {
            const guard = yield* found({ id: input.id, revision: input.revision })
            yield* store.observe({
              id: guard.id,
              revision: guard.revision,
              evaluator: evaluatorVersion,
              evidenceHash: input.evidenceHash,
              questionHash: input.questionHash,
              status: input.status,
              judge: input.judge,
              reason: input.reason,
              at: yield* Clock.currentTimeMillis,
            })
            const kernel = yield* Kernel
            const drift = Coverage.problems({ spec: guard, schemas: yield* outputSchemas(kernel, guard.reads) })
            const judged = yield* proposal(guard, drift)

            return { ...judged.shadow, proposal: judged.proposal }
          }),
        }),
        contribute(guardsApprove).impl({
          name: 'sqlite',
          strength: 'default',
          run: Effect.fn('guard approve')(function* (input) {
            const guard = yield* found(input)
            const pinned = pinnedOf(guard.reads)
            if (pinned.length === 0)
              return yield* refused(
                `guard ${guard.id} r${guard.revision} runs no command and fetches no URL`,
                'Only a revision with `Command` or `Fetch` reads needs approval.',
              )
            const hash = pinnedFingerprint(pinned)
            yield* store.approve({ id: guard.id, hash, revision: guard.revision, at: yield* Clock.currentTimeMillis })

            return {
              id: guard.id,
              revision: guard.revision,
              commands: pinned.map(read => (read._tag === 'Command' ? `${read.as}: ${Command.shown(read)} (in ${read.cwd})` : `${read.as}: ${Fetch.shown(read)}`)),
              hash,
            }
          }),
        }),
      ]
    }),
  })
