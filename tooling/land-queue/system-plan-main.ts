import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path, Runtime, Schema, Stdio } from 'effect'
import { SystemPlan } from './system-plan.ts'

const usage = `node tooling/land-queue/system-plan-main.ts plan --book <tsv> --note <file> [--wall 300] [--lanes 4] [--max-file 120] [--unknown <s>] [--contention 1.4] [--always "<files>"] [--own "<files>"] -- <system files>
node tooling/land-queue/system-plan-main.ts record --book <tsv> --results <vitest json> --root <checkout>

plan    prints the files the gate's system step runs, one per line, and writes the gate note to --note
record  folds a system step's vitest JSON report into the book`

class UsageError extends Schema.TaggedError<UsageError>()('UsageError', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
  override readonly [Runtime.errorReported] = false
}

const flagsOf = (args: ReadonlyArray<string>) => {
  const end = args.indexOf('--')
  const head = end === -1 ? args : args.slice(0, end)
  const flags = new Map<string, string>()
  for (let index = 1; index < head.length; index += 2) flags.set(head[index] ?? '', head[index + 1] ?? '')

  return { command: head[0] ?? '', flags, rest: end === -1 ? [] : args.slice(end + 1) }
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { command, flags, rest } = flagsOf(yield* (yield* Stdio.Stdio).args)
  const required = (name: string) => {
    const value = flags.get(name)
    return value === undefined || value === '' ? Effect.fail(new UsageError({ message: `missing ${name}\n\n${usage}` })) : Effect.succeed(value)
  }
  const number = (name: string, fallback: number) => {
    const value = Number(flags.get(name) ?? '')
    return flags.has(name) && Number.isFinite(value) && value > 0 ? value : fallback
  }
  const listed = (name: string) => (flags.get(name) ?? '').split(/\s+/u).filter(file => file !== '')
  const book = yield* required('--book')
  const durations = SystemPlan.readDurations(yield* fs.readFileString(book).pipe(Effect.orElseSucceed(() => '')))
  if (command === 'plan') {
    const note = yield* required('--note')
    const plan = SystemPlan.plan({
      files: rest.filter(file => file !== ''),
      always: listed('--always'),
      own: listed('--own'),
      durations,
      wallSeconds: number('--wall', 300),
      lanes: number('--lanes', 4),
      maxFileSeconds: number('--max-file', 120),
      ...(flags.has('--unknown') ? { unknownSeconds: number('--unknown', 60) } : {}),
      contention: number('--contention', 1.4),
    })
    yield* fs.writeFileString(note, SystemPlan.note(plan))
    if (plan.run.length > 0) yield* Console.log(plan.run.join('\n'))
    return
  }
  if (command === 'record') {
    const results = yield* fs.readFileString(yield* required('--results')).pipe(Effect.orElseSucceed(() => ''))
    const next = SystemPlan.record({ durations, results, root: yield* required('--root') })
    const temp = `${book}.next`
    yield* fs.makeDirectory(path.dirname(book), { recursive: true })
    yield* fs.writeFileString(temp, SystemPlan.writeDurations(next))
    yield* fs.rename(temp, book)
    return
  }

  return yield* new UsageError({ message: usage })
})

if (import.meta.main)
  program.pipe(
    Effect.catchTag('UsageError', error => Console.error(error.message).pipe(Effect.andThen(Effect.fail(error)))),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  )
