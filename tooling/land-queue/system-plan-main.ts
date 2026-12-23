import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path, Runtime, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { SystemOwn } from './system-own.ts'
import { SystemPlan } from './system-plan.ts'
import { SystemProject } from './system-project.ts'

const usage = `node tooling/land-queue/system-plan-main.ts plan --book <tsv> --note <file> [--wall 300] [--lanes 4] [--max-file 120] [--unknown <s>] [--contention 1.4] [--always "<files>"] [--own "<files>"] [--base <commit>] [--prior "<files>"] [--floor <file>] [--untested <file>] [--deferred <file>] -- <system files>
node tooling/land-queue/system-plan-main.ts order --book <tsv> -- <system files>
node tooling/land-queue/system-plan-main.ts projects -- <system files>
node tooling/land-queue/system-plan-main.ts record --book <tsv> --results <vitest json> --root <checkout>

plan    prints the files the gate's system step runs, one per line, and writes the gate note to --note. With --base, a file
        of --own that differs from that commit only in its path or its module specifiers is planned like a reached one;
        --prior names files an earlier gate saw red: they run whatever the wall. --floor gets the files the step runs to
        completion, --untested the verdict's clause for own files the wall left out, --deferred every file left out, one
        own<TAB><file> or reached<TAB><file> line each
order   prints the files shortest first by the book, one per line
projects  prints <vitest project><TAB><file> for each file, as the checkout in the working directory sorts them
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

const git = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make('git', [...args], { extendEnv: true, stdin: 'ignore', stderr: 'ignore' }))
      const [text, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode], { concurrency: 'unbounded' })
      if (Number(code) !== 0) return yield* new UsageError({ message: `git ${args.join(' ')} exited ${String(code)}` })

      return text
    }),
  )
})

/**
 * The system files since `base` that changed nothing but their path or module specifiers, and where each moved file was.
 * A file git or the parser cannot judge is in neither, so it stays the line's own.
 */
const movedSince = Effect.fnUntraced(function* (base: string) {
  const fs = yield* FileSystem.FileSystem
  const status = yield* git(['diff', '-M', '-l0', '--name-status', '--diff-filter=MR', base, 'HEAD', '--', '*.system.test.ts'])
  const pairs = status.split('\n').flatMap(line => {
    const [kind = '', old = '', now = old] = line.split('\t')
    return kind === '' ? [] : [{ old, now }]
  })
  const same = yield* Effect.forEach(
    pairs,
    ({ old, now }) => Effect.zipWith(git(['show', `${base}:${old}`]), fs.readFileString(now), SystemOwn.onlySpecifiers).pipe(Effect.orElseSucceed(() => false)),
    { concurrency: 8 },
  )

  return {
    unchanged: new Set(pairs.filter((_, index) => same[index] === true).map(pair => pair.now)),
    moved: new Map(pairs.filter(pair => pair.old !== pair.now).map(pair => [pair.now, pair.old])),
  }
})
const nothingMoved = { unchanged: new Set<string>(), moved: new Map<string, string>() }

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
  if (command === 'projects') {
    const quarantined = yield* SystemProject.quarantined
    for (const file of rest) yield* Console.log(`${SystemProject.of(file, quarantined)}\t${file}`)
    return
  }
  const listed = (name: string) => (flags.get(name) ?? '').split(/\s+/u).filter(file => file !== '')
  const book = yield* required('--book')
  const durations = SystemPlan.readDurations(yield* fs.readFileString(book).pipe(Effect.orElseSucceed(() => '')))
  const rootsOf = (root: string) => fs.realPath(root).pipe(Effect.match({ onSuccess: real => [root, real], onFailure: () => [root] }))
  if (command === 'plan') {
    const note = yield* required('--note')
    const base = flags.get('--base') ?? ''
    const { unchanged, moved } =
      base === '' ? nothingMoved : yield* movedSince(base).pipe(Effect.catch(error => Console.error(error.message).pipe(Effect.as(nothingMoved))))
    const prior = listed('--prior')
    const plan = SystemPlan.plan({
      files: rest.filter(file => file !== ''),
      always: [...listed('--always'), ...prior],
      own: listed('--own').filter(file => !unchanged.has(file)),
      durations: SystemPlan.named({ durations, roots: yield* rootsOf(path.resolve('.')), moved }),
      wallSeconds: number('--wall', 300),
      lanes: number('--lanes', 4),
      maxFileSeconds: number('--max-file', 120),
      ...(flags.has('--unknown') ? { unknownSeconds: number('--unknown', 60) } : {}),
      contention: number('--contention', 1.4),
      quarantined: yield* SystemProject.quarantined,
    })
    yield* fs.writeFileString(note, SystemPlan.note(plan))
    const [floor = '', untested = '', deferred = ''] = [flags.get('--floor'), flags.get('--untested'), flags.get('--deferred')]
    if (untested !== '') yield* fs.writeFileString(untested, SystemPlan.untested(plan))
    if (floor !== '') yield* fs.writeFileString(floor, plan.floor.map(file => `${file}\n`).join(''))
    if (deferred !== '') yield* fs.writeFileString(deferred, SystemPlan.deferredList(plan))
    if (plan.run.length > 0) yield* Console.log(plan.run.join('\n'))
    return
  }
  if (command === 'order') {
    const named = SystemPlan.named({ durations, roots: yield* rootsOf(path.resolve('.')), moved: new Map() })
    const files = SystemPlan.shortestFirst({ files: rest.filter(file => file !== ''), durations: named })
    if (files.length > 0) yield* Console.log(files.join('\n'))
    return
  }
  if (command === 'record') {
    const results = yield* fs.readFileString(yield* required('--results')).pipe(Effect.orElseSucceed(() => ''))
    const roots = yield* rootsOf(yield* required('--root'))
    const next = SystemPlan.record({ durations: SystemPlan.named({ durations, roots, moved: new Map() }), results, roots })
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
