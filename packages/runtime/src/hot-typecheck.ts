import { Host } from '@notrecode/host'
import { Effect, Path, Queue, Ref, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `notre serve --hot` type errors (plans/work/true-hmr.md, "Type errors under `--hot`"): reported, not blocking. No scoped
 * check met the owner's 2 s bound on the M4 under load, so a save is served as before and the packages it touched are then
 * checked in the background by the repository's own `node tooling/typecheck/main.ts <package>…` (tsrs, persisted
 * incremental state). Each package's errors are a `hot:` line and its own health entry; its next clean check answers it.
 */
export interface HotTypecheckOptions {
  /** The checkout root: where `tooling/typecheck/main.ts` lives. */
  readonly root: string
  readonly report: (line: string) => Effect.Effect<void>
  readonly reportHealth: (input: {
    readonly source: string
    readonly problem: string
    readonly hint: string
    readonly error?: string
    readonly status?: 'recovered'
  }) => Effect.Effect<void>
}

/** A package to check: its directory and the name its health entry carries. */
export interface TypecheckedPackage {
  readonly root: string
  readonly name: string
}

/** One tsrs diagnostic line: `plugins/a/src/b.ts(12,3): error TS2322: …`, relative to the checkout. */
const diagnosticLine = /^([^\s(][^(]*)\((\d+),(\d+)\): error (TS\d+): (.*)$/u

const parseDiagnostic = (line: string) => {
  const [, file, row, column, code, message] = diagnosticLine.exec(line.trim()) ?? []
  if (file === undefined || row === undefined || column === undefined || code === undefined || message === undefined) return []
  return [{ file, row, column, code, message }]
}

/**
 * Starts the checker in the current scope; the answer queues the packages a save touched. One check runs at a time and
 * the packages saved meanwhile make the next one: an interrupted tsrs would leave its incremental state half written.
 */
export const startHotTypecheck = Effect.fn('hot typecheck start')(function* (options: HotTypecheckOptions) {
  const path = yield* Path.Path
  const host = yield* Host
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const saved = yield* Queue.unbounded<TypecheckedPackage>()
  /** Each package's open problem, by its health source. */
  const failing = yield* Ref.make(new Map<string, string>())

  const run = (packages: ReadonlyArray<TypecheckedPackage>) =>
    Effect.gen(function* () {
      const relativeRoots = packages.map(each => path.relative(options.root, each.root))
      const handle = yield* spawner.spawn(
        ChildProcess.make(host.execPath, [path.join(options.root, 'tooling', 'typecheck', 'main.ts'), ...relativeRoots], {
          cwd: options.root,
          stdin: 'ignore',
        }),
      )
      const [stdout, stderr] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))], {
        concurrency: 2,
      })
      const code = yield* handle.exitCode
      const diagnostics = `${stdout}\n${stderr}`.split('\n').flatMap(parseDiagnostic)
      if (code !== 0 && diagnostics.length === 0) {
        yield* options.report(`hot: the type check of ${relativeRoots.join(', ')} did not run (exit ${code}): ${`${stderr}${stdout}`.trim().slice(-300)}`)
        return
      }
      yield* Effect.forEach(
        packages,
        each =>
          Effect.gen(function* () {
            const source = `hot:types ${each.name}`
            const own = diagnostics.filter(diagnostic => path.join(options.root, diagnostic.file).startsWith(`${each.root}${path.sep}`))
            const previous = (yield* Ref.get(failing)).get(source)
            const [first] = own
            if (first === undefined) {
              if (previous === undefined) return
              yield* Ref.update(failing, all => new Map([...all].filter(([key]) => key !== source)))
              yield* options.reportHealth({ source, problem: previous, hint: 'A later check of its saves found no type errors.', status: 'recovered' })
              yield* options.report(`hot: ${each.name} type-checks again`)
              return
            }
            const more = own.length > 1 ? ` (and ${own.length - 1} more)` : ''
            const problem = `${each.name} has type errors: ${first.file}:${first.row}:${first.column} ${first.code} ${first.message}${more}`
            if (previous === problem) return
            if (previous !== undefined)
              yield* options.reportHealth({ source, problem: previous, hint: 'A later check found other errors.', status: 'recovered' })
            yield* Ref.update(failing, all => new Map(all).set(source, problem))
            yield* options.reportHealth({
              source,
              problem,
              hint: `The save is served anyway. Fix it and save: the next check answers this. node --run typecheck -- ${path.relative(options.root, each.root)} lists every error.`,
            })
            yield* options.report(`hot: ${problem}`)
          }),
        { discard: true },
      )
    }).pipe(Effect.scoped)

  yield* Effect.gen(function* () {
    while (true) {
      const packages = [...new Map((yield* Queue.takeAll(saved)).map(each => [each.root, each])).values()]
      yield* run(packages).pipe(Effect.catchCause(cause => options.report(`hot: the type check could not run: ${String(cause)}`)))
    }
  }).pipe(Effect.forkScoped)

  return (packages: ReadonlyArray<TypecheckedPackage>) => Effect.sync(() => void Queue.offerAllUnsafe(saved, packages))
})
