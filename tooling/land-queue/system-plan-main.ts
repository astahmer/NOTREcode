import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path, Runtime, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { CutFirst } from './cut-first.ts'
import { chooseDeferred } from './deferred-choice.ts'
import { type DeferredKind, SystemDeferred } from './system-deferred.ts'
import { SystemOwn } from './system-own.ts'
import { SystemPlan } from './system-plan.ts'
import { SystemProject } from './system-project.ts'
import { SystemReach } from './system-reach.ts'

const usage = `node tooling/land-queue/system-plan-main.ts plan --book <tsv> --note <file> [--wall 300] [--reached-wall 180] [--gate-logs <folder>] [--lanes 4] [--max-file 120] [--unknown <s>] [--contention 1.4] [--always "<files>"] [--own "<files>"] [--base <commit>] [--prior "<files>"] [--floor <file>] [--untested <file>] [--deferred <file>] -- <system files>
node tooling/land-queue/system-plan-main.ts order --book <tsv> [--within <s>] [--too-long <file>] -- <system files>
node tooling/land-queue/system-plan-main.ts projects -- <system files>
node tooling/land-queue/system-plan-main.ts kinds
node tooling/land-queue/system-plan-main.ts prices --book <tsv> --results <vitest results json> -- <test files>
node tooling/land-queue/system-plan-main.ts reached --base <commit> [--note <file>]
node tooling/land-queue/system-plan-main.ts record --book <tsv> --results <vitest json> --root <checkout>
node tooling/land-queue/system-plan-main.ts defer --changed <file> [--cut-first 0|1] [--system <file>] [--direct <file>] [--linked <file>] [--moved <file>] [--unrun <file>]

plan    prints the files the gate's system step runs, one per line, and writes the gate note to --note. With --base, a file
        of --own that differs from that commit only in its path or its module specifiers is planned like a reached one;
        --prior names files an earlier gate saw red: they run whatever the wall. --floor gets the files the step runs to
        completion, --untested the verdict's clause for own files the wall left out, --deferred every file left out, one
        own<TAB><file> or reached<TAB><file> line each. The files the line only reaches get --reached-wall seconds inside
        --wall: those a gate kept under --gate-logs refused a line for (its system.new) first, then the cheapest
order   prints the files shortest first by the book, one per line. With --within, a file whose recorded time is longer goes
        to --too-long instead, one <file><TAB><seconds> line each
projects  prints <vitest project><TAB><file> for each file, as the checkout in the working directory sorts them
kinds     prints the deferred kinds in the order the after-push runner keeps, one line
prices    prints <file><TAB><seconds><TAB>recorded|assumed for each named file: its recorded test seconds, or the fallback
reached  prints the system files that lead to what changed since --base without having changed (system-reach.ts), and on
        stderr each change too many of them lead to, then each file left out for that; --note gets the verdict's clause
record  folds a system step's vitest JSON report into the book
defer   prints the after-push list: every system file and the closest 300 other left-out files, the rest as skipped<TAB>file.
        Files with no known link (--unrun) take places only with --cut-first 1; otherwise they print as unit<TAB>file and
        are never queued`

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
/** The system files each kept gate refused a line for, the latest gate first: a folder is named by the time its gate ended. */
const redBefore = Effect.fnUntraced(function* (gateLogs: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folders = yield* fs.readDirectory(gateLogs).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const reds = yield* Effect.forEach(
    folders.toSorted().toReversed(),
    folder => fs.readFileString(path.join(gateLogs, folder, 'system.new')).pipe(Effect.orElseSucceed(() => '')),
    { concurrency: 16 },
  )

  return reds.map(text => text.split('\n').flatMap(line => (line === '' ? [] : [line.replace(/ > .*$/u, '')]))).filter(files => files.length > 0)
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
    for (const file of rest) {
      const project = SystemProject.deferred(file, quarantined)
      yield* Console.log(`${project}\t${file}`)
    }
    return
  }
  if (command === 'kinds') {
    yield* Console.log(SystemDeferred.kinds.join(' '))
    return
  }
  if (command === 'defer') {
    const read = (name: string) => {
      const file = flags.get(name) ?? ''
      return file === '' ? Effect.succeed('') : fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))
    }
    const [system, direct, linked, moved, unrun, changed] = yield* Effect.all([
      read('--system'),
      read('--direct'),
      read('--linked'),
      read('--moved'),
      read('--unrun'),
      read('--changed'),
    ])
    const lines = (text: string) => text.split('\n').filter(line => line !== '')
    const files: Array<{ readonly kind: DeferredKind; readonly file: string; readonly reason?: string; readonly direct?: boolean }> = []
    for (const line of lines(system)) {
      const [word = '', file = ''] = line.split('\t')
      const kind = SystemDeferred.kinds.find(each => each === word)
      if (kind !== undefined && file !== '') files.push({ kind, file })
    }
    for (const line of lines(direct)) {
      const file = line.split('\t')[0] ?? ''
      if (file !== '') files.push({ kind: 'near', file, direct: true })
    }
    for (const line of lines(linked)) {
      const [file = '', reason = ''] = line.split('\t')
      if (file !== '') files.push({ kind: 'near', file, ...(reason === '' ? {} : { reason }) })
    }
    for (const line of lines(moved)) {
      const file = line.split('\t')[0] ?? ''
      if (file !== '') files.push({ kind: 'near', file, direct: true })
    }
    // Unit files compete for the cap only with LAND_RUN_CUT_FIRST=1 (`--cut-first 1`). Without it they are all named as `unit`
    // here and `deferred_pending` writes them as skipped: never queued, never run.
    const cutFirst = flags.get('--cut-first') === '1'
    const unitRows: Array<string> = []
    // A unit row whose file is already a near or system row is that row: a file is named once.
    const named = new Set(files.map(entry => entry.file))
    for (const line of lines(unrun)) {
      const file = line.split('\t')[0] ?? ''
      if (file === '' || named.has(file)) continue
      named.add(file)
      if (cutFirst) files.push({ kind: 'unit', file })
      else unitRows.push(file)
    }
    const choice = chooseDeferred({ files, changed: lines(changed) })
    for (const { kind, file } of choice.kept) yield* Console.log(`${kind}\t${file}`)
    for (const file of choice.skipped) yield* Console.log(`skipped\t${file}`)
    for (const file of unitRows) yield* Console.log(`unit\t${file}`)
    return
  }
  if (command === 'prices') {
    const bookPath = flags.get('--book') ?? ''
    const resultsPath = flags.get('--results') ?? ''
    const bookText = bookPath === '' ? '' : yield* fs.readFileString(bookPath).pipe(Effect.orElseSucceed(() => ''))
    const resultsText = resultsPath === '' ? '' : yield* fs.readFileString(resultsPath).pipe(Effect.orElseSucceed(() => ''))
    const systemDurations = SystemPlan.readDurations(bookText)
    const unitSeconds = CutFirst.unitSeconds(resultsText)
    const unknownUnit = number('--unknown-unit', 4)
    const unknownSystem = Math.ceil(SystemPlan.unknownPrice(systemDurations))
    for (const file of rest.filter(name => name !== '')) {
      const systemFile = file.endsWith('.system.test.ts') || SystemProject.outsideUnit(file)
      const recorded = systemFile ? SystemPlan.price(systemDurations.get(file)) : unitSeconds.get(file)
      const seconds = Math.ceil(recorded ?? (systemFile ? unknownSystem : unknownUnit))
      yield* Console.log(`${file}\t${String(seconds)}\t${recorded === undefined ? 'assumed' : 'recorded'}`)
    }
    return
  }
  if (command === 'reached') {
    const base = yield* required('--base')
    const paths = (text: string) => text.split('\0').filter(file => file !== '')
    const changed = paths(yield* git(['diff', '--name-only', '--no-renames', '-z', '--diff-filter=AMD', base, 'HEAD']))
    // A deleted file still counts: a system file that names it must run.
    const files = new Set([...paths(yield* git(['ls-files', '-z'])), ...changed])
    const reached = yield* SystemReach.of({ files, changed, text: file => fs.readFileString(file).pipe(Effect.orElseSucceed(() => '')) })
    const split = SystemReach.split(reached, new Set(changed))
    const { run, left } = split
    const note = flags.get('--note') ?? ''
    if (note !== '') yield* fs.writeFileString(note, SystemReach.note(split))
    for (const line of left) yield* Console.error(line)
    for (const file of split.through) yield* Console.error(`not run\t${file}`)
    for (const file of run) yield* Console.log(file)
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
      reachedSeconds: number('--reached-wall', 180),
      redBefore: flags.has('--gate-logs') ? yield* redBefore(flags.get('--gate-logs') ?? '') : [],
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
    const { files, tooLong } = SystemPlan.fitting({
      files: SystemPlan.shortestFirst({ files: rest.filter(file => file !== ''), durations: named }),
      durations: named,
      withinSeconds: number('--within', Number.POSITIVE_INFINITY),
    })
    const list = flags.get('--too-long') ?? ''
    if (list !== '') yield* fs.writeFileString(list, tooLong.map(({ file, seconds }) => `${file}\t${String(seconds)}\n`).join(''))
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
