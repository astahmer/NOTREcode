import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Effect, FileSystem, Option, Path } from 'effect'
import { parseCLI, type TestProject } from 'vitest/node'
import { TestLeaks } from '../../../tooling/test-leaks/leaks.ts'
// The `servedBundleRun` key `provide` writes is declared beside its reader, `servedBundle`.
import type {} from '@notrecode/web-testing'

const prefix = 'notrecode-served-bundle-'
const ownedName = /^notrecode-served-bundle-(\d+)-/u
/** A run directory that names no owner predates owner names; one older than this belongs to no run still going. */
const ownerlessMs = 24 * 60 * 60 * 1000

/**
 * The run directories, named after the vitest process that owns them. vitest answers SIGINT and SIGTERM with
 * `process.exit()` and skips every global teardown, so an interrupted or killed run cannot remove its own: the next run
 * removes each one whose owner is gone.
 */
export class ServedBundleRuns {
  static prefixFor(owner: number) {
    return `${prefix}${owner}-`
  }

  /**
   * Removes the run directories under `root` whose owning pid is not in `live`, and the ownerless ones older than a day;
   * answers what it removed.
   */
  static readonly sweep = Effect.fn('served bundle sweep')(function* (options: {
    readonly root: string
    readonly live: ReadonlySet<number>
    readonly now: number
  }) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const orphaned = (name: string) =>
      Effect.gen(function* () {
        if (!name.startsWith(prefix)) return false
        const owner = ownedName.exec(name)?.[1]
        if (owner !== undefined) return !options.live.has(Number(owner))
        const info = yield* fs.stat(path.join(options.root, name)).pipe(Effect.option)

        return Option.isSome(info) && Option.isSome(info.value.mtime) && options.now - info.value.mtime.value.getTime() >= ownerlessMs
      })
    const orphans = (yield* Effect.filter(yield* fs.readDirectory(options.root), orphaned)).toSorted().map(name => path.join(options.root, name))
    yield* Effect.forEach(orphans, orphan => fs.remove(orphan, { recursive: true, force: true }), { discard: true })

    return orphans
  })

  /** Empties `run`, so the next file that needs the bundle builds it again from the sources as they are now. */
  static readonly empty = Effect.fn('served bundle empty')(function* (run: string) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* Effect.forEach(yield* fs.readDirectory(run), name => fs.remove(path.join(run, name), { recursive: true, force: true }), { discard: true })
  })
}

/** The files this run was asked for, read as Vitest reads its command line; `vitest related` names them as an option. */
const askedFiles = () => {
  const { filter, options } = parseCLI(['vitest', ...process.argv.slice(2)], { allowUnknownOptions: true })
  return [...filter, ...[options.related ?? []].flat()]
}

/** A file that opens a session of the shared browser harness, and so reads the built page. */
const opensPage = /\b(?:openSession|devServer)\b/u

/**
 * Builds the page, or finds it in the machine's store, before the first test when a file of this run opens a session: a
 * cold build takes a minute, longer than most tests may. A file this misses, and a page that does not build, are left to
 * the first session: only the files that need the page fail for it.
 */
const pageFor = Effect.fn('built page for the run')(function* (files: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const wanted = yield* Effect.findFirst(files, file => Effect.map(fs.readFileString(file), text => opensPage.test(text)))
  if (Option.isNone(wanted)) return undefined
  const { makePage } = yield* Effect.promise(() => import('@notrecode/web-testing/built-page'))

  return yield* makePage.pipe(Effect.catchCause(() => Effect.succeed(undefined)))
})

/** A file that starts the run's `--no-web` bundle of the CLI. */
const startsCli = /\b(?:builtCli|cliBundle)\b/u

/**
 * Builds the CLI bundle before the first test when a file of this run starts it: the first case to ask would otherwise
 * build it inside its own limit, and go red on a loaded machine. A file this misses builds it itself; a build that fails
 * is told by each file that needs it.
 */
const cliFor = Effect.fn('built CLI for the run')(function* (options: { readonly run: string; readonly files: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  const wanted = yield* Effect.findFirst(options.files, file => Effect.map(fs.readFileString(file), text => startsCli.test(text)))
  if (Option.isNone(wanted)) return
  const { makeCliBundle } = yield* Effect.promise(() => import('@notrecode/web-testing/built-page'))
  yield* makeCliBundle(options.run).pipe(Effect.ignoreCause)
})

/**
 * Gives the system run one empty directory, outside the checkout, for the served web proofs' shared `notre` bundle, and
 * removes it when the run ends; first it removes what interrupted runs left. The bundle with the web UI stays lazy: the
 * first file that needs it builds it, so a run with no served proof pays nothing. A vitest process that stays up (watch mode)
 * sets up once and runs many times, so each rerun starts from an empty directory and
 * makes its page and its CLI again: an edit in between must reach both.
 */
export const setup = async (project: TestProject) => {
  const run = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const created = yield* fs.makeTempDirectory({ prefix: ServedBundleRuns.prefixFor(process.pid) })
      yield* ServedBundleRuns.sweep({ root: path.dirname(created), live: yield* TestLeaks.pids, now: yield* Clock.currentTimeMillis })

      return created
    }).pipe(Effect.provide(NodeServices.layer)),
  )
  project.provide('servedBundleRun', run)
  const makeShares = async () => {
    const { testFiles } = await project.globTestFiles(askedFiles())
    await Effect.runPromise(cliFor({ run, files: testFiles }).pipe(Effect.provide(NodeServices.layer)))
    project.provide('builtPage', await Effect.runPromise(pageFor(testFiles).pipe(Effect.provide(NodeServices.layer))))
  }
  await makeShares()
  project.onTestsRerun(async () => {
    await Effect.runPromise(ServedBundleRuns.empty(run).pipe(Effect.provide(NodeServices.layer)))
    await makeShares()
  })
  return () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fs.remove(run, { recursive: true, force: true })
      }).pipe(Effect.provide(NodeServices.layer)),
    )
}
