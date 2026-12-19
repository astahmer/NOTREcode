import { Clauses } from '@notrecode/kernel/clause'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { migrate } from '@notrecode/storage'
import { Clock, Effect, Option } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type Guard,
  GuardNotFound,
  GuardRefused,
  type GuardRead,
  type GuardSpec,
  guardsCreate,
  guardsEval,
  guardsGet,
  guardsList,
  guardsRevise,
} from './contracts.ts'
import { decide, type ReadResult } from './evaluate.ts'
import { guardExposures } from './exposures.ts'
import { makeStore, migrations } from './store.ts'

const refused = (message: string, hint: string) => new GuardRefused({ message, hint })

/** Why a read cannot be one, or null: a guard reads loaded query operations only, and never another guard. */
const readProblem = Effect.fn('guard read check')(function* (kernel: KernelShape, read: GuardRead) {
  if (read.as === 'item') return `${read.as}: \`item\` names the scope element; read under another name`
  if (read.op.startsWith('guards.')) return `${read.as}: a guard cannot read another guard (${read.op})`
  const operation = yield* Effect.option(kernel.operation(read.op))
  if (Option.isNone(operation)) return `${read.as}: ${read.op} is not a loaded operation`

  return operation.value.kind === 'query' ? null : `${read.as}: ${read.op} is a ${operation.value.kind}, and a guard reads only query operations`
})

/** The spec, refused before it is stored when a read or a pattern could never evaluate. */
const validate = Effect.fn('guard validate')(function* (spec: GuardSpec) {
  const kernel = yield* Kernel
  const names = spec.reads.map(read => read.as)
  const repeated = names.find((name, index) => names.indexOf(name) !== index)
  if (repeated !== undefined) return yield* refused(`two reads are named ${repeated}`, 'Give every read its own `as`.')
  const problems = (yield* Effect.forEach(spec.reads, read => readProblem(kernel, read))).filter(problem => problem !== null)
  if (problems.length > 0) return yield* refused(problems.join('; '), 'Read a loaded query operation: `notre operations` lists them with their kind.')
  const [broken] = Clauses.brokenPatterns(spec.clauses)
  if (broken !== undefined) return yield* refused(`${broken.path}: /${broken.matches}/ is not a valid regular expression`, 'Fix the pattern.')

  return spec
})

/** One read. The operation is checked again, since a plugin may have unloaded or changed since the guard was stored. */
const runRead = Effect.fn('guard read')(function* (kernel: KernelShape, read: GuardRead) {
  const problem = yield* readProblem(kernel, read)
  if (problem !== null) return { _tag: 'Failed', as: read.as, op: read.op, reason: problem } satisfies ReadResult
  const result = yield* Effect.result(kernel.invokeEncoded(read.op, read.input ?? {}))
  if (result._tag === 'Failure') {
    const error = result.failure
    const reason = error._tag === 'OperationFailed' ? `${error._tag}: ${JSON.stringify(error.error)}` : `${error._tag}: ${error.message}`

    return { _tag: 'Failed', as: read.as, op: read.op, reason } satisfies ReadResult
  }
  const next = read.cursor === undefined ? undefined : Clauses.readPath(result.success, read.cursor)

  return { _tag: 'Read', as: read.as, op: read.op, output: result.success, more: next !== undefined && next !== null } satisfies ReadResult
})

/** Guards over SQLite (plan 32 §6.4 C2): stored by hand, revised as immutable revisions, evaluated without a model. */
export const guardsPlugin = () =>
  definePlugin({
    id: 'guards',
    version: '0.1.0',
    operations: [guardsCreate, guardsRevise, guardsGet, guardsList, guardsEval],
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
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
            const guard = yield* found({ id: input.id })
            const kernel = yield* Kernel
            const reads = yield* Effect.forEach(guard.reads, read => runRead(kernel, read), { concurrency: 4 })
            const now = yield* Clock.currentTimeMillis

            return decide({ guard, reads, now })
          }),
        }),
      ]
    }),
  })
