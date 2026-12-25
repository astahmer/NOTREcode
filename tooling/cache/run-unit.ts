import { Clock, Console, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Host } from '@notrecode/host'
import { recordOf, traceOf } from '@notrecode/project-checks/test-select'
import { TrackedLinks } from '@notrecode/project-checks/tracked-links'
import { Gates } from '../land/gates.ts'
import { quarantineList, SystemProject } from '../land-queue/system-project.ts'
import { type CacheContext, envParts, toolchainOf, type VitestOutcome } from './cache.ts'
import { linksOf, manifestsIn, resolutionParts, untrackedIn } from './closure.ts'
import { listedBy, type Listing, listingOf } from './listing.ts'
import { ignoredFolders, ignoredIn, neverThere, withIgnored } from './ignored.ts'
import { changedSince, installedIn, replacedSince } from './installed.ts'
import { outsideIn } from './outside.ts'
import { digest, readTree, type Tree } from './inputs.ts'
import { movedInput } from './moved.ts'
import { type Closure, Passes, type Scopes } from './passes.ts'
import { releasedIn } from './released.ts'
import { harnessOnly, vitestEnv } from './tasks.ts'

/**
 * Unit test files behind the verdict store, for a gate and for anyone who runs `main.ts vitest`. The run itself is an ordinary `vitest run` in a child that holds no signing key. It traces what each file
 * reads and records what it loads; this process reads the tree before and after, and stores a file's pass only under the
 * closure that very run recorded, so a pass describes exactly the bytes it was earned on.
 */

class RunUnitFailed extends Schema.TaggedError<RunUnitFailed>()('RunUnitFailed', { message: Schema.String, hint: Schema.String }) {}

const Verdicts = Schema.Struct({
  unhandled: Schema.Number,
  /** Vitest was told to stop before every test had run. */
  cut: Schema.Boolean,
  files: Schema.Array(
    Schema.Struct({
      file: Schema.String,
      state: Schema.String,
      flaky: Schema.Boolean,
      passed: Schema.Number,
      tests: Schema.Number,
      millis: Schema.Number,
    }),
  ),
})
const decodeVerdicts = Schema.decodeUnknownEffect(Schema.fromJsonString(Verdicts))
const OwnTrace = Schema.Struct({
  file: Schema.String,
  read: Schema.Array(Schema.String),
  listed: Schema.Array(Schema.String),
  walked: Schema.Array(Schema.String),
  probed: Schema.Array(Schema.String),
  /** What it read or listed outside the checkout, and what it only asked about there, with the answer. */
  outside: Schema.Array(Schema.String),
  asked: Schema.Record(Schema.String, Schema.String),
  unseen: Schema.Boolean,
  addons: Schema.Boolean,
})
const decodeTrace = Schema.decodeUnknownOption(Schema.fromJsonString(OwnTrace))
const Listed = Schema.Array(Schema.Struct({ file: Schema.String }))
const loadReporter = 'tooling/vitest/load-reporter.ts'
const readsFolder = 'node_modules/.vitest/reads'

const bundler = String.raw`(?:vite|rolldown|rollup|esbuild|tsdown|webpack|wrangler|miniflare|lightningcss|oxc-resolver)(?:/[^'"\n]*)?|yumcss/vite|vitest/node`
const typeImport = /^\s*(?:import|export)\s+type\b[^;'"]*?\bfrom\s*['"][^'"\n]*['"]/gmu
/** A bundler reads sources natively, and a value injected by Vitest's main process was built there: no trace sees either. */
const readsUnseen = new RegExp(
  String.raw`(?:\bfrom|\bimport|\b(?:require|resolve)\()\s*(['"])(?:${bundler})\1|\bimport\(\s*['"]esbuild['"]|\binject\(\s*['"]`,
  'u',
)
/** Loaded on demand: it only counts in a worker that holds a native addon, or 700 files would pay for one setting. */
const readsUnseenOnDemand = new RegExp(String.raw`\bimport\(\s*(['"])(?:${bundler})\1`, 'u')

/**
 * What every keyed run sees, a gate, its shard on another host and a run by hand alike, so one pass serves them all. Only
 * `land-git.sh` sets the second one, and a value the key holds and one side lacks keeps each from the other's passes.
 */
const pinned = { CI: '1', NOTRECODE_HEAVY_QUEUE: 'off' }

/** Vite looks for these files in its main process: a new one that matches reaches the test, and no trace sees the folders. */
const globs = /\bimport\.meta\.glob\b/u

/** `node_modules` itself, a scope or `.bin` in it: listing one says which names it holds. */
const holdsPackages = /(?:^|\/)node_modules(?:\/(?:@[^/]+|\.bin))?$/u

/** Whether what a test file loaded can read this checkout out of the trace's sight; each source is read once per run. */
const unseenReaders = Effect.fn('cache unseen readers')(function* (input: { readonly cwd: string; readonly modules: Iterable<string> }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const always = new Set<string>()
  const onDemand = new Set<string>()
  const globbing = new Set<string>()
  yield* Effect.forEach(
    new Set(input.modules),
    module =>
      Effect.map(fs.readFileString(path.join(input.cwd, module)).pipe(Effect.orElseSucceed(() => '')), text => {
        const code = text.replace(typeImport, '')
        if (globs.test(code)) globbing.add(module)
        if (readsUnseen.test(code)) always.add(module)
        else if (readsUnseenOnDemand.test(code)) onDemand.add(module)
      }),
    { concurrency: 32, discard: true },
  )

  return {
    unseen: (loaded: ReadonlyArray<string>, addons: boolean) => loaded.some(module => always.has(module) || (addons && onDemand.has(module))),
    globs: (loaded: ReadonlyArray<string>) => loaded.some(module => globbing.has(module)),
  }
})

/**
 * The unit files the filters name. Exact test files are taken as they are: asking Vitest costs seconds a gate already spent.
 * Only a quarantined one and one of another project are left out here, as the `unit` project leaves them out: handed over,
 * Vitest never reports them, and an unreported file counts as red (2026-12-23: a quarantined tree guard refused every
 * full gate). `left` counts them, for a caller that checks every file it named is answered for.
 */
const filesOf = Effect.fn('cache unit files')(function* (input: {
  readonly cwd: string
  readonly filters: ReadonlyArray<string>
  readonly tracked: ReadonlySet<string>
}) {
  const exact = input.filters.every(filter => /(?<!\.system)\.test\.ts$/u.test(filter) && input.tracked.has(filter))
  if (input.filters.length > 0 && exact) {
    const quarantined = yield* SystemProject.quarantinedIn(input.cwd)
    const named = [...new Set(input.filters)]
    const out = named.filter(file => quarantined.has(file))
    if (out.length > 0) yield* Console.error(`quarantined, not run: ${out.join(', ')}`)
    const elsewhere = named.filter(file => !quarantined.has(file) && SystemProject.outsideUnit(file))
    if (elsewhere.length > 0) yield* Console.error(`not in the unit project, not run: ${elsewhere.join(', ')}`)
    const files = named.filter(file => !quarantined.has(file) && !SystemProject.outsideUnit(file))

    return { files, left: named.length - files.length }
  }
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const target = yield* fs.makeTempFileScoped({ suffix: '.json' })
  const args = ['node_modules/vitest/vitest.mjs', 'list', '--project', 'unit', '--filesOnly', `--json=${target}`, ...input.filters]
  const result = yield* Gates.runCommand({ command: 'node', args, cwd: input.cwd, timeout: '120 seconds' })
  if (result.code !== 0)
    return yield* new RunUnitFailed({ message: `vitest list failed: ${result.stderr.trim()}`, hint: 'Check vitest.config.ts and the filters.' })
  const listed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Listed))(yield* fs.readFileString(target))
  const root = yield* fs.realPath(input.cwd)

  return { files: listed.map(entry => path.relative(root, entry.file)), left: 0 }
})

/** What each file of the run that just ended read, listed, probed and started (`tooling/vitest/trace-reads.ts`). */
const ownTraces = Effect.fn('cache unit traces')(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folder = path.join(cwd, readsFolder)
  const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const texts = yield* Effect.forEach(names, name => Effect.option(fs.readFileString(path.join(folder, name))), { concurrency: 32 })

  return new Map(texts.flatMap(Option.toArray).flatMap(text => Option.toArray(decodeTrace(text)).map(trace => [trace.file, trace] as const)))
})

/**
 * The scope of a pass earned on an installation nobody vouches for. No trace names an imported package, and pnpm keeps a
 * hand-edited one, so such a pass speaks for this checkout and this `node_modules` folder only: a checkout made later at
 * the same path has another folder.
 */
const ownScope = Effect.fn('cache own scope')(function* (input: { readonly cwd: string; readonly project: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folder = yield* Effect.option(fs.stat(path.join(input.cwd, 'node_modules')))
  const made = Option.match(folder, {
    onNone: () => 'no installation',
    onSome: info => `${info.dev} ${Option.getOrElse(info.ino, () => 0)} ${Option.match(info.birthtime, { onNone: () => 0, onSome: at => at.getTime() })}`,
  })

  return yield* digest(['vitest checkout v1', input.project, yield* fs.realPath(input.cwd), made])
})

/** Vitest's own closing line with the served and left out files in it, for the readers that count files (`ShardPlan.complete`). */
const summaryLine = (counts: { readonly failed: number; readonly passed: number; readonly cached: number; readonly left: number }) =>
  ` Test Files  ${[
    ...(counts.failed > 0 ? [`${counts.failed} failed`] : []),
    ...(counts.passed > 0 ? [`${counts.passed} passed`] : []),
    ...(counts.cached > 0 ? [`${counts.cached} cached`] : []),
    ...(counts.left > 0 ? [`${counts.left} left out`] : []),
  ].join(' | ')} (${counts.failed + counts.passed + counts.cached + counts.left})`

const sameTree = (one: Tree, other: Tree) => one.size === other.size && [...one].every(([file, id]) => other.get(file) === id)

export const runVitest = Effect.fn('cache vitest run')(function* (input: {
  readonly context: CacheContext
  readonly filters: ReadonlyArray<string>
  /** Passed to Vitest as they are (`--maxWorkers=2`). */
  readonly args?: ReadonlyArray<string>
  /** Name the files that would run, and run nothing: a caller sizes and shards the work with it. */
  readonly plan?: boolean
}) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { cwd, frozenInstall } = input.context
      // Only a run that installed for itself speaks for others (`ownScope`).
      const signer = frozenInstall === true ? input.context.signer : undefined
      const shelf = { stores: input.context.stores, trust: input.context.trust, trusted: input.context.trusted }
      const environment = { ...input.context.environment, ...pinned }
      const scopesOf = Effect.fn('cache unit scopes')(function* (at: Tree, releases: Effect.Success<ReturnType<typeof releasedIn>>) {
        const released = releases(at)
        const [resolution, toolchain] = yield* Effect.all([resolutionParts({ cwd, tree: at }), toolchainOf(cwd)], { concurrency: 2 })
        const project = yield* digest(['vitest project v5', ...toolchain, ...resolution, ...envParts(vitestEnv(environment), environment)])

        return Effect.fn('cache unit file scopes')(function* (file: string) {
          const part = released(file)
          const scope = part === undefined ? project : yield* digest([project, part])
          const scopes: Scopes = frozenInstall === true ? [scope] : [yield* ownScope({ cwd, project: scope }), scope]

          return scopes
        })
      })
      /** The checkout as every key sees it, read once before the run and once after it. A tree that did not move keeps its listings. */
      const look = Effect.fn('cache unit look')(function* (earlier?: { readonly tree: Tree; readonly tracked: Listing }) {
        const [tree, releases, installed, ignored, outside] = yield* Effect.all(
          [readTree(cwd), releasedIn(cwd), installedIn(cwd), ignoredIn(cwd), outsideIn()],
          {
            concurrency: 'unbounded',
          },
        )
        const [scopes, links, manifests] = yield* Effect.all([scopesOf(tree, releases), linksOf({ cwd, tree }), manifestsIn({ cwd, tree })], {
          concurrency: 'unbounded',
        })

        const tracked = earlier !== undefined && sameTree(earlier.tree, tree) ? earlier.tracked : listingOf(tree)

        return { tree, scopes, links, installed, ignored, manifests, outside, tracked, listing: withIgnored({ tree, listing: tracked, ignored, installed }) }
      })
      const before = yield* look()
      const { ignored, installed, links, listing, manifests, outside, scopes, tracked, tree } = before
      const { files, left } = yield* filesOf({ cwd, filters: input.filters, tracked: new Set(tree.keys()) })
      const looked = yield* Effect.forEach(
        files,
        file =>
          (input.context.read
            ? Effect.flatMap(scopes(file), projects => Passes.find({ shelf, file, projects, tree, links, listing, installed, manifests, outside }))
            : Effect.succeedNone
          ).pipe(Effect.map(pass => ({ file, pass }))),
        { concurrency: 16 },
      )
      const missFiles = looked.filter(entry => Option.isNone(entry.pass)).map(entry => entry.file)
      const cached = files.length - missFiles.length
      const outcome = { files: files.length, hits: cached, missFiles, ranFiles: missFiles.slice(0, 15) }
      const nothing = { failed: [], unhandled: 0, stored: 0, notes: [], unseen: [], passedTests: 0, ran: 0 }
      if (input.plan === true || missFiles.length === 0) {
        if (input.plan !== true) yield* Console.log(summaryLine({ failed: 0, passed: 0, cached, left }))
        return { ...outcome, ...nothing, ranFiles: [], millis: (yield* Clock.currentTimeMillis) - started } satisfies VitestOutcome
      }

      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'cache-unit-' })
      const verdictFile = path.join(scratch, 'verdicts.json')
      // Only the traces this run writes again: a gate folds those of its earlier run into the lander's map.
      yield* Effect.forEach(missFiles, file => fs.remove(path.join(cwd, readsFolder, `${file.replaceAll('/', '__')}.json`), { force: true }), {
        concurrency: 32,
        discard: true,
      })
      // The child inherits this process's own variables, so those are hidden too, whatever environment the caller named.
      const inherited = Object.keys({ ...(yield* (yield* Host).env), ...environment })
      const hidden = Object.fromEntries(inherited.flatMap(name => (harnessOnly(name) ? [[name, undefined]] : [])))
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const spawned = yield* Clock.currentTimeMillis
      const child = yield* spawner.spawn(
        ChildProcess.make(
          'node',
          [
            'node_modules/vitest/vitest.mjs',
            'run',
            '--project',
            'unit',
            '--reporter=default',
            ...((yield* fs.exists(path.join(cwd, loadReporter))) ? [`--reporter=./${loadReporter}`] : []),
            `--reporter=${path.join(import.meta.dirname, 'verdict-reporter.ts')}`,
            ...(input.args ?? []),
            ...missFiles,
          ],
          {
            cwd,
            env: { ...hidden, ...pinned, NOTRECODE_TRACE_READS: '1', NOTRECODE_CACHE_VERDICTS: verdictFile },
            extendEnv: true,
            stdin: 'ignore',
            stdout: 'inherit',
            stderr: 'inherit',
          },
        ),
      )
      const code = Number(yield* child.exitCode)
      const verdicts = yield* fs.readFileString(verdictFile).pipe(
        Effect.flatMap(decodeVerdicts),
        Effect.mapError(
          () =>
            new RunUnitFailed({
              message: `vitest exited ${code} and reported no verdict`,
              hint: 'The run crashed: its own output is above. Run the files again.',
            }),
        ),
      )
      // Main's full trace, where a gate brought it: it only ever adds inputs to what this run saw.
      const [after, recorded, own, traced] = yield* Effect.all([look({ tree, tracked }), recordOf(cwd, new Set(missFiles)), ownTraces(cwd), traceOf(cwd)], {
        concurrency: 'unbounded',
      })
      const [record, merged] = [Option.getOrUndefined(recorded), Option.getOrUndefined(traced)]
      const readers = yield* unseenReaders({
        cwd,
        modules: missFiles.flatMap(file => [file, ...(record?.files.get(file) ?? [])]).filter(module => tree.has(module)),
      })
      const notes: Array<string> = []
      const unseen: Array<VitestOutcome['unseen'][number]> = []
      const untracked = untrackedIn(tree)
      const root = yield* fs.realPath(cwd)
      const isFolder = (at: string) =>
        Effect.map(
          Effect.option(fs.stat(at)),
          Option.exists(info => info.type === 'Directory'),
        )
      const packages = yield* Effect.option(fs.realPath(path.join(cwd, 'node_modules/.pnpm')))
      /** Whether an untracked path ends outside the checkout, where no gate rebuilds it. An installed package may be shared. */
      const leaves = Effect.fn('cache path leaves')(function* (named: string) {
        const real = yield* Effect.option(fs.realPath(path.join(cwd, named)))
        const homes = [root, ...Option.toArray(packages)]

        return Option.exists(real, at => !homes.some(home => at === home || at.startsWith(`${home}/`)))
      })
      // A pass from another pool is no pass in the project's own (a test may change its folder in a process, never in a thread).
      const otherPool = input.args?.some(arg => arg.startsWith('--pool=')) === true
      if (otherPool) notes.push('run in a pool named on the command line: its passes were not stored')
      const known = new Set(verdicts.files.map(entry => entry.file))
      // A file Vitest was given and never reported did not pass, whatever the exit code says.
      const failed = [...verdicts.files.filter(entry => entry.state === 'failed').map(entry => entry.file), ...missFiles.filter(file => !known.has(file))]
      // A run somebody ended (Vitest itself exits with 0 or 1) says nothing about its files: a red may be the kill, and a
      // stored red ends the file's passes.
      const cut = verdicts.cut || code > 1
      const unhandled = verdicts.unhandled === 0 && (cut || (code !== 0 && failed.length === 0)) ? 1 : verdicts.unhandled
      yield* Console.log(summaryLine({ failed: failed.length, passed: missFiles.length - failed.length, cached, left }))
      if (cut) notes.push('the run was cut short: nothing from it was stored, neither pass nor red')
      else if (unhandled > 0) notes.push(`${unhandled} error(s) outside a test: nothing from this run was stored`)

      const keepOne = Effect.fn('cache unit keep')(function* (verdict: (typeof verdicts.files)[number]) {
        const { file } = verdict
        const modules = record?.files.get(file)
        const trace = own.get(file)
        const earlier = merged?.get(file)
        const refuse = (why: string) => Effect.sync(() => void notes.push(`${file}: ${why}, not stored`)).pipe(Effect.as(0))
        if (verdict.state !== 'passed' && verdict.state !== 'failed') return 0
        if (modules === undefined || trace === undefined || record === undefined) return yield* refuse('its run left no record')
        // The config loads the quarantine list only to choose which files run, so what it holds is no input of one that ran
        // (an edit ended every stored pass, 2026-12-23); `released.ts` has the one thing it does say. `entries.ts`, which
        // reads it, stays an input, and so does the list for a test that loads or reads it itself.
        const [ownFolders, earlierFolders] = [listedBy(trace), listedBy(earlier)]
        const closure: Closure = {
          read: [...record.inputs.filter(path => path !== quarantineList), ...modules, ...trace.read, ...(earlier?.read ?? [])],
          listed: [...ownFolders.listed, ...earlierFolders.listed],
          walked: [...ownFolders.walked, ...earlierFolders.walked, ...(readers.globs([file, ...modules]) ? ['.'] : [])],
          probed: [...trace.probed, ...(earlier?.probed ?? [])],
          outside: Object.keys(trace.asked),
        }
        // A red is kept all the same: it can only end passes.
        if (verdict.state === 'passed' && (trace.unseen || readers.unseen([file, ...modules], trace.addons))) {
          unseen.push({ file, millis: verdict.millis })
          return 0
        }
        const projects = yield* scopes(file)
        const [key] = yield* Passes.passKeysOf({ file, projects, closure, tree, links, listing, installed, manifests, outside })
        const [afterKey] = yield* Passes.passKeysOf({
          file,
          projects: yield* after.scopes(file),
          closure,
          tree: after.tree,
          links: after.links,
          listing: after.listing,
          installed: after.installed,
          manifests: after.manifests,
          outside: after.outside,
        })
        if (key !== afterKey) return yield* refuse(`an input changed while it ran (${yield* movedInput({ file, closure, before, after })})`)
        const base = { shelf, signer, file, projects, tree, closure, millis: verdict.millis, links, listing, installed, manifests, outside }
        if (verdict.state === 'failed') return yield* Passes.keep({ ...base, passed: false }).pipe(Effect.as(0))
        if (otherPool) return 0
        if (verdict.flaky) return yield* refuse('passed after a retry')
        if (verdict.passed === 0) return yield* refuse('no test in it passed')
        // A skipped test proves nothing, and why it was skipped (a tool this host lacks, a run cut short) is in no key.
        if (verdict.passed !== verdict.tests) return yield* refuse(`only ${verdict.passed} of its ${verdict.tests} tests ran and passed`)
        // What a file outside the checkout holds is in no key: a pass outlived an edit of one (2026-12-25).
        const [foreign] = trace.outside
        if (foreign !== undefined) return yield* refuse(`it used ${foreign}, outside the checkout`)
        for (const [asked, answer] of Object.entries(trace.asked))
          if ((yield* after.outside(asked)) !== answer) return yield* refuse(`${asked}, outside the checkout, changed while it ran`)
        const opened = TrackedLinks.behind(links, [...closure.read, ...closure.probed])
        const folders = TrackedLinks.behind(links, [...closure.listed, ...closure.walked])
        const walked = TrackedLinks.behind(links, closure.walked)
        if (opened === undefined || folders === undefined || walked === undefined) return yield* refuse('it followed a link out of the checkout')
        // Vitest asks every test file whether it has a snapshot file, and reads the one it finds: asked for, not read and not there now, it never was.
        const snapshot = path.join(path.dirname(file), '__snapshots__', `${path.basename(file)}.snap`)
        const ownSnapshot = closure.read.includes(snapshot) || (yield* fs.exists(path.join(cwd, snapshot))) ? undefined : snapshot
        // The key says what is at a path git does not track, read after the run: what changed or went since Vitest started is not what the tests saw.
        for (const [paths, names] of [
          [opened.paths, false],
          [folders.paths, true],
        ] as const)
          for (const seen of new Set(paths.filter(input => untracked(input) && input !== ownSnapshot))) {
            if (yield* neverThere({ cwd, named: seen, before: ignored, untracked })) continue
            // A folder only asked for says that it is there; `node_modules`, a scope or `.bin` says its names. Both are in the key.
            const says = names ? holdsPackages.test(seen) : yield* isFolder(path.join(cwd, seen))
            if (!says && (yield* leaves(seen))) return yield* refuse(`${seen} leads out of the checkout`)
            if (yield* changedSince({ at: path.join(cwd, seen), names, since: spawned })) return yield* refuse(`${seen} changed while it ran`)
            if (yield* replacedSince({ root, named: seen, untracked, since: spawned })) return yield* refuse(`the way to ${seen} changed while it ran`)
          }
        for (const folder of new Set(walked.paths.flatMap(at => ignoredFolders(ignored, at))))
          if (yield* changedSince({ at: path.join(cwd, folder), names: true, since: spawned })) return yield* refuse(`${folder} changed while it ran`)
        yield* Passes.keep({ ...base, passed: true })

        return 1
      })
      const stored = unhandled > 0 ? [] : yield* Effect.forEach(verdicts.files, keepOne, { concurrency: 16 })
      if (unseen.length > 0)
        notes.push(`${unseen.length} file(s) started a child process or loaded a native module, whose reads nothing records: no pass stored for them`)

      return {
        ...outcome,
        ran: verdicts.files.length,
        failed,
        unhandled,
        stored: stored.reduce((sum, one) => sum + one, 0),
        passedTests: verdicts.files.reduce((sum, entry) => sum + entry.passed, 0),
        millis: (yield* Clock.currentTimeMillis) - started,
        notes,
        unseen,
      } satisfies VitestOutcome
    }),
  )
})
