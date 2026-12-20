import { Clauses } from '@notrecode/kernel/clause'
import { contribute } from '@notrecode/kernel/contribution'
import type { WireError } from '@notrecode/kernel/errors'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { migrate } from '@notrecode/storage'
import { Clock, Effect, Option, Record, Result, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { Command } from './command.ts'
import {
  type CommandRead,
  type Guard,
  GuardNotFound,
  GuardRefused,
  type GuardRead,
  type QueryRead,
  type GuardSpec,
  guardsApprove,
  guardsCreate,
  guardsEval,
  guardsGet,
  guardsList,
  guardsReview,
  guardsRevise,
} from './contracts.ts'
import { Coverage, type OutputSchemas } from './coverage.ts'
import { decide, itemReview, type ReadResult } from './evaluate.ts'
import { guardExposures } from './exposures.ts'
import { Review } from './review.ts'
import { makeStore, migrations } from './store.ts'

type Json = typeof Schema.Json.Type

const refused = (message: string, hint: string) => new GuardRefused({ message, hint })

/** What a read invokes: a `Checks` read is `checks.done` for its thread, always whole; a `Command` read invokes nothing. */
const queryOf = (read: Exclude<GuardRead, CommandRead>): QueryRead =>
  'op' in read ? read : { as: read.as, op: 'checks.done', input: { threadId: read.threadId }, complete: { _tag: 'Always' } }

const isCommand = (read: GuardRead): read is CommandRead => '_tag' in read && read._tag === 'Command'

const queriesOf = (reads: ReadonlyArray<GuardRead>) => reads.flatMap(read => (isCommand(read) ? [] : [queryOf(read)]))

const commandsOf = (reads: ReadonlyArray<GuardRead>) => reads.filter(isCommand)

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
    .filter(read => ('op' in read || read._tag === 'Command') && read.complete === undefined && listed.has(read.as) && !isDependent(read))
    .map(read => `${read.as}: a guard lists ${listed.get(read.as)}, so the read must declare \`complete\``)
  if (undeclared.length > 0)
    return yield* refused(undeclared.join('; '), 'Say how the read knows it returned everything: `Always`, a `Cursor`, a `Flag`, a `Total` or a `Limit`.')
  const unsafe = commandsOf(spec.reads).flatMap(read => Command.problem(read) ?? [])
  if (unsafe.length > 0)
    return yield* refused(unsafe.join('; '), 'Run a read-only verb first (`git log`, `jj log`, `gh pr view`, `gh api` with GET), with no global options.')
  const problems = (yield* Effect.forEach(queriesOf(spec.reads), read => readProblem(kernel, read))).filter(problem => problem !== null)
  if (problems.length > 0) return yield* refused(problems.join('; '), 'Read a loaded query operation: `notre operations` lists them with their kind.')
  const [broken] = Clauses.brokenPatterns(spec.clauses)
  if (broken !== undefined) return yield* refused(`${broken.path}: /${broken.matches}/ is not a valid regular expression`, 'Fix the pattern.')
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
const shortOf = (input: { readonly read: QueryRead | CommandRead; readonly output: Json; readonly now: number }) => {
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
  if ('op' in input.read || input.read._tag === 'Command')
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

type Runner = { readonly spawner: Option.Option<ChildProcessSpawner.ChildProcessSpawner['Service']>; readonly approved: boolean }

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
  if (isCommand(guardRead)) return yield* runCommand(guardRead, input.runner)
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

/** Guards over SQLite (plan 32 §6.4 C2): stored by hand, revised as immutable revisions, evaluated without a model. */
export const guardsPlugin = () =>
  definePlugin({
    id: 'guards',
    version: '0.1.0',
    operations: [guardsCreate, guardsRevise, guardsGet, guardsList, guardsEval, guardsReview, guardsApprove],
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)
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
        const commands = commandsOf(guard.reads)
        const approved = commands.length > 0 && (yield* store.approved({ id: guard.id, hash: Command.fingerprint(commands) }))
        const runner = { spawner, approved }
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

        return { reads, schemas, verdict: decide({ guard, reads, drift, now }) }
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
              ...itemReview({ guard, reads: evaluated.reads, now: evaluated.verdict.evaluatedAt, clauseWords }),
            }
          }),
        }),
        contribute(guardsApprove).impl({
          name: 'sqlite',
          strength: 'default',
          run: Effect.fn('guard approve')(function* (input) {
            const guard = yield* found(input)
            const commands = commandsOf(guard.reads)
            if (commands.length === 0)
              return yield* refused(`guard ${guard.id} r${guard.revision} runs no command`, 'Only a revision with `Command` reads needs approval.')
            const hash = Command.fingerprint(commands)
            yield* store.approve({ id: guard.id, hash, revision: guard.revision, at: yield* Clock.currentTimeMillis })

            return {
              id: guard.id,
              revision: guard.revision,
              commands: commands.map(read => `${read.as}: ${Command.shown(read)} (in ${read.cwd})`),
              hash,
            }
          }),
        }),
      ]
    }),
  })
