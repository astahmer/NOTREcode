/**
 * Which reads answer the same from a boot of only their plan's plugins as from every built-in. The shipped table gives a
 * boot set to the reads listed in `tooling/cli-exposed-snapshot/compared.ts` alone; this is the comparison that list rests
 * on, and that README says how to add a read.
 *
 *     node apps/cli/bench/compared-reads.ts [operation ...]
 *
 * One scratch home with data in it (`./compared-reads-fixture.ts`) serves every query three times: on every built-in, on
 * its own boot set behind the watch a one-shot command runs under, and on every built-in again, so a value that moves by
 * itself (a clock, a load, a pid) is told from one the smaller boot changed. A read passes when the answer is the same,
 * holds data, reached nothing left out and wrote no file. Exit 1 when a listed read does not pass.
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Cause, ConfigProvider, Console, Effect, Exit, FileSystem, Layer, Option, Path, Predicate, Ref, Schema, Stdio, Stream, Terminal } from 'effect'
import { ChildProcess } from 'effect/process'
import { exposedManifest, type ExposedOperation } from '../src/exposed/manifest.ts'
import { narrowWatch, onNarrowed } from '../src/exposed/watched-kernel.ts'
import { stdioOutput } from '../src/output.ts'
import { withCliRuntime } from '../src/runtime.ts'
import { type Places, type Subjects, writeData, writeFiles } from './compared-reads-fixture.ts'

class ReadsDiffer extends Schema.TaggedError<ReadsDiffer>()('ReadsDiffer', { message: Schema.String, hint: Schema.String }) {}

const JsonSchema = Schema.Struct({
  required: Schema.optional(Schema.Array(Schema.String)),
  properties: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ type: Schema.optional(Schema.Unknown), enum: Schema.optional(Schema.Array(Schema.Json)) })),
  ),
})
type Property = NonNullable<(typeof JsonSchema.Type)['properties']>[string]

type Inputs = Readonly<Record<string, Schema.Json>>

/** The data's own subjects by the name a field gives them. */
const subjectsBy = (operation: string, subjects: Subjects, places: Places) =>
  new Map<string, Schema.Json>([
    ['thread', subjects.thread],
    ['threadId', subjects.thread],
    ['threads', [subjects.thread]],
    ['runId', subjects.run],
    ['reviewId', subjects.review],
    ['commit', subjects.commit],
    ['project', places.project],
    ['cwd', places.project],
    ['path', 'a.ts'],
    ['name', 'hello'],
    ['query', operation === 'sessions.search' ? 'sticky scroll' : 'hello'],
    ['url', 'http://127.0.0.1:9/'],
    ...(operation === 'sessions.show' ? [['id', subjects.session] as const] : []),
    ...(operation.startsWith('accounts.') ? [['id', subjects.account] as const] : []),
  ])

/** A value the field's type takes, for a field that names no subject. */
const valueOf = (property: Property | undefined): Schema.Json => {
  if (property?.type === 'integer' || property?.type === 'number') return 1
  if (property?.type === 'array') return ['a']

  return property?.type === 'boolean' ? false : 'trunk'
}

/** The inputs a read is asked with: its required fields, and once more about the thread when it can be. */
const inputsOf = (read: ExposedOperation, subjects: Subjects, places: Places): ReadonlyArray<Inputs> => {
  const schema = Option.getOrElse(Schema.decodeUnknownOption(JsonSchema)(read.inputSchema), () => ({ required: [], properties: {} }))
  const required = schema.required ?? []
  const named = subjectsBy(read.operation, subjects, places)
  const base: Inputs = Object.fromEntries(
    required.map(field => [field, schema.properties?.[field]?.enum?.[0] ?? named.get(field) ?? valueOf(schema.properties?.[field])]),
  )
  const about = ['thread', 'threadId'].find(field => schema.properties?.[field] !== undefined && !required.includes(field))

  return about === undefined ? [base] : [base, { ...base, [about]: subjects.thread }]
}

/** An answer as the command prints it with `--json`: a field left undefined is not in it. */
const printed = Schema.decodeEffect(Schema.fromJsonString(Schema.Json))

type Leaves = ReadonlyMap<string, Schema.Json>

interface Answer {
  readonly operation: string
  readonly input: string
  /** The answer's leaves by path; `undefined` when the call failed. */
  readonly leaves: Leaves | undefined
  readonly failure: string | undefined
  /** The operation a smaller boot lacked: the command would start again on every built-in. */
  readonly missed: string | undefined
  readonly stored: ReadonlyArray<string>
}

const leavesOf = (value: Schema.Json, path = '', leaves = new Map<string, Schema.Json>()): Leaves => {
  if (!Predicate.isObjectOrArray(value)) return leaves.set(path, value)
  const entries = Object.entries(value)
  if (entries.length === 0) leaves.set(path, Array.isArray(value) ? '[]' : '{}')
  for (const [key, each] of entries) leavesOf(each, `${path}.${key}`, leaves)

  return leaves
}

const holdsData = (leaves: Leaves) => [...leaves.values()].some(leaf => !['[]', '{}', '', null].some(empty => empty === leaf))

/** Fields that read a clock or the machine: they move between two calls without any plugin changing them. */
const moves = /(\.at|[a-z]At|[mM]illis|\.since(\..*)?|cpu\w*|\.load\..*|\w*[bB]ytes|\.pid|\.share|\.machine\..*|[mM]emory.*|network.*)$/u

/** The fields the smaller boot changed. One that moves, or that differs between the two full boots, must only keep its type. */
const changedBetween = (narrow: Leaves, first: Leaves, second: Leaves) =>
  [...new Set([...narrow.keys(), ...first.keys(), ...second.keys()])].filter(field => {
    if ([narrow, first, second].every(each => each.has(field))) {
      const value = narrow.get(field)
      if (value === first.get(field) || value === second.get(field)) return false
      return !(typeof value === typeof first.get(field) && (moves.test(field) || first.get(field) !== second.get(field)))
    }
    return narrow.has(field) !== first.has(field) && narrow.has(field) !== second.has(field)
  })

/** Every file under `root` with its size and time; a database's write shows in its `-wal` file. Git's index is a cache any status refreshes. */
const filesUnder = Effect.fn('files under')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = (yield* fs.readDirectory(root, { recursive: true })).filter(name => !/(^|\/)\.(git\/(index|.*\.lock$)|jj\/)|-shm$/u.test(name))
  const stamps = yield* Effect.forEach(
    names,
    name =>
      fs.stat(path.join(root, name)).pipe(
        Effect.map(info => (info.type === 'File' ? [[name, `${info.size}:${String(Option.getOrUndefined(info.mtime)?.getTime())}`] as const] : [])),
        Effect.orElseSucceed(() => []),
      ),
    { concurrency: 32 },
  )

  return new Map(stamps.flat())
})

/** Asks every read in `group` on one boot: the whole one, or the smaller one of `only` behind the watch a command runs under. */
const answersOn = (options: {
  readonly group: ReadonlyArray<ExposedOperation>
  readonly only?: ReadonlyArray<string>
  readonly contributors: Parameters<typeof onNarrowed>[0]['contributors']
  readonly subjects: Subjects
  readonly places: Places
  readonly root: string
}) =>
  withCliRuntime(
    ({ kernel }) =>
      Effect.forEach(
        options.group.flatMap(read => inputsOf(read, options.subjects, options.places).map(input => ({ operation: read.operation, input }))),
        ({ operation, input }) =>
          Effect.gen(function* () {
            const watch = yield* narrowWatch
            const use = (served: KernelShape) =>
              served.invokeEncoded(operation, input).pipe(
                Effect.timeout('8 seconds'),
                Effect.flatMap(output => printed(JSON.stringify(output) ?? 'null')),
              )
            const before = yield* filesUnder(options.root)
            const exit = yield* Effect.exit(
              options.only === undefined
                ? use(kernel)
                : onNarrowed({ kernel, watch, operations: [operation], only: options.only, contributors: options.contributors, use }),
            )
            const after = yield* filesUnder(options.root)
            const missed = Option.getOrUndefined(yield* Ref.get(watch.missed))

            return {
              operation,
              input: JSON.stringify(input),
              leaves: Exit.isSuccess(exit) ? leavesOf(exit.value) : undefined,
              failure: Exit.isSuccess(exit) ? undefined : Cause.pretty(exit.cause).split('\n')[0],
              missed,
              stored: [...after].filter(([name, stamp]) => before.get(name) !== stamp).map(([name]) => name),
            } satisfies Answer
          }),
      ),
    options.only === undefined ? { recoverRuns: false } : { onlyBuiltins: options.only, recoverRuns: false },
  )

type Verdict = 'same' | 'empty' | 'starts again' | 'fails' | 'differs' | 'stores'

interface Judged {
  readonly operation: string
  readonly verdict: Verdict
  readonly why: string
}

const judge = (narrow: Answer, first: Answer | undefined, second: Answer | undefined): Judged => {
  const of = (verdict: Verdict, why = ''): Judged => ({ operation: narrow.operation, verdict, why })
  if (narrow.missed !== undefined) return of('starts again', `needs ${narrow.missed}`)
  const failure = narrow.failure ?? first?.failure ?? second?.failure
  if (narrow.leaves === undefined || first?.leaves === undefined || second?.leaves === undefined) return of('fails', failure)
  const changed = changedBetween(narrow.leaves, first.leaves, second.leaves)
  if (changed.length > 0)
    return of(
      'differs',
      changed
        .slice(0, 4)
        .map(field => `${field}: ${String(narrow.leaves?.get(field))} here, ${String(first.leaves?.get(field))} in full`)
        .join('; '),
    )
  // What the first call ever made wrote: later ones may find it done, and a later boot's own files are not the read's.
  const stored = first.stored
  if (stored.length > 0) return of('stores', stored.join(', '))
  return holdsData(narrow.leaves) ? of('same') : of('empty')
}

/** One verdict per read from its inputs': the worst one, and `empty` only when no input got data. */
const worst: ReadonlyArray<Verdict> = ['differs', 'stores', 'starts again', 'fails', 'same', 'empty']
const perRead = (rows: ReadonlyArray<Judged>): ReadonlyArray<Judged> =>
  [...Map.groupBy(rows, row => row.operation).values()].flatMap(own => own.toSorted((a, b) => worst.indexOf(a.verdict) - worst.indexOf(b.verdict)).slice(0, 1))

const environment = (places: Places, extra: Readonly<Record<string, string>> = {}) =>
  Layer.mergeAll(
    NodeServices.layer,
    ConfigProvider.layer(
      ConfigProvider.fromEnv({
        env: { HOME: places.user, NOTRECODE_HOME: places.home, NOTRECODE_PROJECT: places.project, NOTRECODE_SHARED_SERVER: 'off', ...extra },
      }),
    ),
    stdioOutput.pipe(Layer.provideMerge(Stdio.layerTest({ stdin: Stream.empty }))),
    Layer.succeed(
      Terminal.Terminal,
      Terminal.make({
        columns: Effect.succeed(80),
        rows: Effect.succeed(24),
        size: Effect.die('not a terminal'),
        readInput: Effect.die('not a terminal'),
        readLine: Effect.die('not a terminal'),
        display: () => Effect.void,
      }),
    ),
  )

const compare = Effect.fn('compare the reads')(function* (root: string, asked: ReadonlyArray<string>) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const places: Places = { user: root, home: path.join(root, 'notre'), project: path.join(root, 'project'), script: path.join(root, 'turns.json') }
  yield* fs.makeDirectory(places.project, { recursive: true })
  const commit = yield* writeFiles(places)
  const subjects = yield* withCliRuntime(({ kernel }) => writeData(kernel, places, commit), { recoverRuns: false }).pipe(
    Effect.provide(environment(places, { NOTRECODE_SCRIPTED_MODEL: places.script })),
  )

  return yield* Effect.gen(function* () {
    // A set for every query, listed or not: what each would boot if it were listed.
    const { operations, contributors } = yield* withCliRuntime(
      ({ kernel }) =>
        exposedManifest.record(
          kernel,
          Effect.map(kernel.operations, all => new Set(all.filter(each => each.kind === 'query').map(each => each.id))),
        ),
      { recoverRuns: false },
    )
    const reads = operations.filter(read => read.builtins !== undefined && (asked.length === 0 || asked.includes(read.operation)))
    const on = (group: ReadonlyArray<ExposedOperation>, only?: ReadonlyArray<string>) =>
      answersOn({ group, contributors, subjects, places, root, ...(only === undefined ? {} : { only }) })
    const keyed = (answers: ReadonlyArray<Answer>) => new Map(answers.map(answer => [answer.operation + answer.input, answer]))
    const first = keyed(yield* on(reads))
    const sets = [...Map.groupBy(reads, read => read.builtins?.join()).values()]
    yield* Console.error(`${reads.length} reads on ${sets.length} boot sets`)
    const narrow = yield* Effect.forEach(sets, group => on(group, group[0]?.builtins ?? []))
    const second = keyed(yield* on(reads))
    const unset = asked.filter(id => !reads.some(read => read.operation === id))

    return [
      ...perRead(narrow.flat().map(answer => judge(answer, first.get(answer.operation + answer.input), second.get(answer.operation + answer.input)))),
      ...unset.map((operation): Judged => ({ operation, verdict: 'starts again', why: 'its plan names no boot set' })),
    ]
  }).pipe(Effect.provide(environment(places)))
})

const report = Effect.fn('report the reads')(function* (rows: ReadonlyArray<Judged>, asked: ReadonlyArray<string>) {
  const { builtinOperations } = yield* Effect.promise(() => import('../src/exposed/builtin-operations.gen.ts'))
  const listed = new Set(builtinOperations.filter(each => each.kind === 'query' && each.builtins !== undefined).map(each => each.operation))
  const line = (row: Judged) =>
    `${listed.has(row.operation) ? 'listed    ' : 'not listed'}  ${row.verdict.padEnd(12)}  ${row.operation}${row.why === '' ? '' : `  ${row.why}`}`
  yield* Console.log(
    rows
      .toSorted((a, b) => a.operation.localeCompare(b.operation))
      .map(line)
      .join('\n'),
  )
  const passed = new Set(rows.filter(row => row.verdict === 'same').map(row => row.operation))
  const ready = [...passed].filter(id => !listed.has(id)).sort()
  const wrong = [...listed].filter(id => !passed.has(id) && (asked.length === 0 || asked.includes(id))).sort()
  yield* Console.log(`\n${rows.length} reads compared, ${passed.size} the same. Ready to list: ${ready.length === 0 ? 'none' : ready.join(', ')}`)
  if (wrong.length > 0)
    return yield* new ReadsDiffer({
      message: `Listed, but not proven the same: ${wrong.join(', ')}.`,
      hint: 'Fix the read or its data, or take it off tooling/cli-exposed-snapshot/compared.ts and run node --run regen -- --only cli-exposed.',
    })
})

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  if (args[0] === '--in') {
    const asked = args.slice(2)
    return yield* report(yield* compare(args[1] ?? '', asked), asked)
  }
  // A child with a scratch HOME: a read that starts a provider's CLI must find the fixture home, never this person's accounts.
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-compared-reads-' }))
  const child = yield* ChildProcess.make('node', [path.join(import.meta.dirname, 'compared-reads.ts'), '--in', root, ...args], {
    env: { HOME: root },
    extendEnv: true,
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if (Number(yield* child.exitCode) !== 0)
    return yield* new ReadsDiffer({ message: 'The comparison did not pass.', hint: 'Its lines above name each read and why.' })
}).pipe(Effect.scoped)

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
