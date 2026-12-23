import { Host } from '@notrecode/host'
import type { Links } from '@notrecode/project-checks/tracked-links'
import { Clock, Console, Effect, FileSystem, Option, Path, Schema } from 'effect'
import type { Reporter, TestModule, TestSpecification } from 'vitest/node'
import { createVitest } from 'vitest/node'
import { traceOf, recordOf, type CheckoutClosure, type FileTrace } from '../../plugins/project-checks/src/test-select.ts'
import { Gates } from '../land/gates.ts'
import { closureParts, linksOf, listingOf } from './closure.ts'
import { digest, readTree, selectInputs, type Tree } from './inputs.ts'
import { typecheckToolchain, unitKey, unitsOf, type TypecheckUnit } from './packages.ts'
import { isManifest, type Task, vitestEnv, vitestGlobalRoots } from './tasks.ts'
import { type Entry, type Signer, type Store, Stores, type Trust, type TrustedKeys } from './store.ts'

/**
 * Run a task or a set of test files only when no trusted result exists for exactly these inputs. A key is the sha256 of
 * the task, the toolchain, the environment it reads and the content id of every file its verdict depends on; a result is
 * stored only when it passed and those inputs did not move while it ran, so a hit always describes these bytes.
 *
 * A test file is keyed by its own closure — the modules its recorded run loaded and the files it was traced reading —
 * never by the tree: a landing changes a few files, and every test file whose closure did not move still hits.
 */

export interface CacheContext {
  readonly cwd: string
  readonly stores: ReadonlyArray<Store>
  readonly trust: Trust
  readonly trusted: TrustedKeys
  readonly signer: Signer | undefined
  readonly environment: Readonly<Record<string, string | undefined>>
  /** Run everything, still recording results: the "no cache" baseline with the same bookkeeping. */
  readonly read: boolean
}

/**
 * A vitest call that threw: a config error or a run that crashed the runner. A failure a person can act on, so it keeps a
 * `hint` instead of reaching the gate as a defect with a stack.
 */
export class CacheFailed extends Schema.TaggedError<CacheFailed>()('CacheFailed', { message: Schema.String, hint: Schema.String }) {}

/** One vitest call, its rejection mapped into `CacheFailed`: vitest throws where these callers expect a typed failure. */
const vitestCall = <A>(what: string, evaluate: () => Promise<A>, hint: string) =>
  Effect.tryPromise({
    try: evaluate,
    catch: error => new CacheFailed({ message: `${what}: ${error instanceof Error ? error.message : String(error)}`, hint }),
  })

export interface TaskOutcome {
  readonly task: string
  readonly key: string
  readonly ok: boolean
  readonly hit: string | undefined
  readonly millis: number
  readonly detail: string
}

/** What a result depends on besides repository files: the Node binary, the platform, and the installed toolchain. */
const toolchainOf = Effect.fn('cache toolchain')(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const installed = yield* fs.readFileString(path.join(cwd, 'node_modules/.pnpm/lock.yaml')).pipe(Effect.orElseSucceed(() => 'not installed'))
  const manifest = yield* fs.readFileString(path.join(cwd, 'node_modules/vitest/package.json')).pipe(Effect.orElseSucceed(() => '{}'))
  const version = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ version: Schema.String })))(manifest).pipe(
    Effect.orElseSucceed(() => ({ version: 'unknown' })),
  )

  return [`node ${host.nodeVersion ?? 'unknown'}`, `${host.platform}-${host.arch}`, `vitest ${version.version}`, `installed ${yield* digest([installed])}`]
})

const envParts = (names: ReadonlyArray<string>, environment: CacheContext['environment']) => names.map(name => `${name}=${environment[name] ?? ''}`)

const fileParts = (inputs: ReadonlyArray<readonly [string, string]>) => inputs.map(([file, id]) => `${file} ${id}`)

/**
 * The command as one framed string: each argument is prefixed by its length, so the positions the runner hands to argv are
 * the positions the key hashes. A plain join would let one value holding spaces collide with two arguments, and lose an
 * empty one.
 */
const argvParts = (command: ReadonlyArray<string>) => command.map(argument => `${argument.length}:${argument}`)

export const taskKey = Effect.fn('cache task key')(function* (input: { readonly task: Task; readonly tree: Tree; readonly context: CacheContext }) {
  const inputs = selectInputs({ tree: input.tree, roots: input.task.roots })
  const key = yield* digest([
    // v2 frames every argument; a v1 key joined argv with spaces and must miss rather than be read back.
    'task v2',
    input.task.name,
    ...argvParts(input.task.command),
    ...(yield* toolchainOf(input.context.cwd)),
    ...envParts(input.task.env, input.context.environment),
    ...fileParts(inputs),
  ])

  return { key, inputs: inputs.length }
})

const store = Effect.fn('cache store')(function* (input: { readonly context: CacheContext; readonly entry: Entry }) {
  const entry = input.context.signer === undefined ? input.entry : yield* Stores.sign({ entry: input.entry, signer: input.context.signer })
  yield* Effect.forEach(input.context.stores, target => target.put(entry), { concurrency: 'unbounded', discard: true })
})

const tail = (text: string, lines = 40) => text.split('\n').slice(-lines).join('\n')

export const runTask = Effect.fn('cache task run')(function* (input: { readonly task: Task; readonly context: CacheContext }) {
  const started = yield* Clock.currentTimeMillis
  const before = yield* readTree(input.context.cwd)
  const { key } = yield* taskKey({ task: input.task, tree: before, context: input.context })
  const found = input.context.read
    ? yield* Stores.lookup({ stores: input.context.stores, key, trust: input.context.trust, trusted: input.context.trusted })
    : Option.none()
  if (Option.isSome(found)) {
    const earned = found.value.entry
    return {
      task: input.task.name,
      key,
      ok: true,
      hit: found.value.from,
      millis: (yield* Clock.currentTimeMillis) - started,
      detail: `passed in ${Math.round(earned.millis)} ms at ${earned.at}${earned.signer === undefined ? '' : ` by ${earned.signer}`}`,
    } satisfies TaskOutcome
  }
  const [command = '', ...args] = input.task.command
  const ran = yield* Clock.currentTimeMillis
  const result = yield* Gates.runCommand({ command, args, cwd: input.context.cwd, timeout: '1800 seconds' })
  const millis = (yield* Clock.currentTimeMillis) - ran
  const ok = result.code === 0 && !result.timedOut
  const output = `${result.stdout}\n${result.stderr}`.trim()
  const log = tail(output)
  const after = yield* taskKey({ task: input.task, tree: yield* readTree(input.context.cwd), context: input.context })
  const stable = after.key === key
  if (ok && stable) {
    yield* store({ context: input.context, entry: { version: 1, key, task: input.task.name, ok, millis, at: new Date().toISOString(), log } })
  }

  return {
    task: input.task.name,
    key,
    ok,
    hit: undefined,
    millis: (yield* Clock.currentTimeMillis) - started,
    detail: ok ? (stable ? 'stored' : 'not stored: its inputs changed while it ran') : output,
  } satisfies TaskOutcome
})

/**
 * Files a test module imported, from the server's module graph: every repository file reachable from the test file. The
 * graph is shared by every file of the run, so a dynamic import another file resolved adds an edge this file's walk then
 * follows: the set grows with what ran alongside it. A manifest therefore keeps the union of its passes (more inputs
 * can only cause a miss, never a wrong hit), which also makes the key stable from one run to the next.
 */
const importedFiles = (input: { readonly module: TestModule; readonly cwd: string }): ReadonlyArray<string> | undefined => {
  const graph = input.module.project.vite.environments['ssr']?.moduleGraph
  const root = graph?.getModuleById(input.module.moduleId)
  if (root === undefined) return undefined
  const seen = new Set<string>()
  const stack = [root]
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    const file = node.file
    if (file === null || seen.has(file)) continue
    seen.add(file)
    stack.push(...node.importedModules)
  }
  return [...seen].filter(file => file.startsWith(`${input.cwd}/`) && !file.includes('/node_modules/')).map(file => file.slice(input.cwd.length + 1))
}

const flaky = (module: TestModule) => [...module.children.allTests()].some(test => test.diagnostic()?.flaky === true)

export interface VitestOutcome {
  readonly files: number
  readonly hits: number
  readonly ran: number
  /** The first files that ran, to see what an edit invalidated. */
  readonly ranFiles: ReadonlyArray<string>
  /** Every file that has no pass for its closure: what a caller sizes (and shards) before running anything. */
  readonly missFiles: ReadonlyArray<string>
  readonly failed: ReadonlyArray<string>
  /**
   * Errors Vitest reports outside any test: an unhandled rejection, a crash while a file loaded. Nothing from such a run
   * is stored, so its verdict is not a pass however many assertions passed — the run's own decision reads this count,
   * rather than inheriting the exit status Vitest sets as a side effect.
   */
  readonly unhandled: number
  readonly stored: number
  readonly millis: number
  readonly notes: ReadonlyArray<string>
}

/** Whether a run proved anything: no failed file, and no error outside a test. */
export const vitestOk = (outcome: VitestOutcome) => outcome.failed.length === 0 && outcome.unhandled === 0

/**
 * The inputs every test file shared before a record existed: the whole tree outside the module graph. It is only the
 * fallback of a checkout with no record (a fresh clone, a fixture repository), where nothing can name a file's closure:
 * the pass then misses whenever any non-module file or manifest moves, which is a rerun, never a wrong hit.
 */
const moduleShaped = /\.(?:[cm]?[jt]sx?)$/u

/**
 * The fallback key of a checkout with no record: the toolchain, the environment allowlist and the whole tree outside the
 * module graph — every file git tracks that is not module-shaped, plus every top-level file, every `package.json`, the
 * harness roots and the patches. A lane that reads a fixture through the FileSystem reads a file no import edge names,
 * so with no record to name it this is the only safe set.
 */
const fallbackKey = Effect.fn('cache vitest fallback key')(function* (input: {
  readonly tree: Tree
  readonly cwd: string
  readonly environment: CacheContext['environment']
}) {
  return yield* digest([
    // v3 keys a test file by its recorded closure below; a v2 manifest was keyed against the whole tree and must miss.
    'vitest v3',
    ...(yield* toolchainOf(input.cwd)),
    ...envParts(vitestEnv(input.environment), input.environment),
    ...fileParts(
      [...input.tree]
        .filter(([file]) => !file.includes('/') || isManifest(file) || !moduleShaped.test(file) || vitestGlobalRoots.some(root => file.startsWith(`${root}/`)))
        .sort(),
    ),
  ])
})

/**
 * A recorded test file's key: the project's own inputs, the file's content, and its closure. `None` for a file no record
 * knows, which the caller then keys by the whole-tree fallback, and for one that left the checkout through a link.
 */
export const closureKeyOf = Effect.fn('cache vitest file key')(function* (input: {
  readonly file: string
  readonly tree: Tree
  readonly modules: ReadonlyArray<string> | undefined
  readonly trace: FileTrace | undefined
  /** The project part: the toolchain, the environment allowlist and the project's config and global-setup inputs. */
  readonly project: string
  readonly links: Links
  readonly listing: (folder: string) => Effect.Effect<string>
}) {
  const parts = yield* closureParts(input)

  if (parts === undefined) return Option.none<string>()
  return Option.some(yield* digest(['vitest result v3', input.project, `${input.file} ${input.tree.get(input.file) ?? 'missing'}`, ...parts]))
})

/**
 * One line on stderr per red file, as it ends: `{"failing":"<file>"}`. The report on stdout names them only after the whole
 * batch ended and its passes were stored, which a gate waited 131 s for (2026-12-23) with the red file among the first.
 */
const failingLines = (input: { readonly relative: (file: string) => string; readonly print: (line: string) => Promise<void> }): Reporter => ({
  onTestModuleEnd: async module => {
    if (module.state() === 'failed') await input.print(JSON.stringify({ failing: input.relative(module.moduleId) }))
  },
})

/**
 * Per-file test results. A file whose closure did not move is a hit: the closure is what the checkout already records
 * (Vitest's record of the modules it loaded) and what main-check traced it reading, plus the toolchain and the project's
 * own inputs (its config and global setup). A file no record knows, and every file of a checkout with no record, falls
 * back to the whole-tree key above, so an unrecorded checkout reruns exactly as it always did.
 */
export const runVitest = Effect.fn('cache vitest run')(function* (input: {
  readonly context: CacheContext
  readonly projects: ReadonlyArray<string>
  readonly filters: ReadonlyArray<string>
  readonly cacheable: ReadonlyArray<string>
  /** Plan only: name the files that would run, and run nothing. A caller uses it to size (and shard) the work. */
  readonly plan?: boolean
}) {
  const started = yield* Clock.currentTimeMillis
  const cwd = input.context.cwd
  const tree = yield* readTree(cwd)
  const record = yield* recordOf(cwd)
  const traces = yield* traceOf(cwd)
  const toolchain = yield* toolchainOf(cwd)
  const listing = listingOf(tree)
  const links = yield* linksOf({ cwd, tree })
  /** What every test file shares: the toolchain, the environment allowlist and the project's own config inputs. */
  const projectOf = (tree: Tree, record: CheckoutClosure | undefined) =>
    digest([
      'vitest project v3',
      ...toolchain,
      ...envParts(vitestEnv(input.context.environment), input.context.environment),
      ...(record?.inputs ?? []).map(file => `${file} ${tree.get(file) ?? 'missing'}`),
    ])
  const project = yield* projectOf(tree, Option.getOrUndefined(record))
  const global = yield* fallbackKey({ tree, cwd, environment: input.context.environment })
  const relative = (file: string) => (file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file)
  const runPrint = Effect.runPromiseWith(yield* Effect.context())
  const failing = failingLines({ relative, print: line => runPrint(Console.error(line)) })
  const vitest = yield* vitestCall(
    'starting vitest',
    () => createVitest('test', { root: cwd, run: true, watch: false, project: [...input.projects], passWithNoTests: true, reporters: ['dot', failing] }),
    'Check vitest.config.ts: every --project name must be a project it declares, and the file must load on its own.',
  )
  return yield* Effect.gen(function* () {
    yield* vitestCall('running vitest', () => vitest.standalone(), 'A vitest config hook threw: fix vitest.config.ts and rerun.')
    const specifications = yield* vitestCall(
      'collecting test files',
      () => vitest.globTestSpecifications([...input.filters]),
      'Check that the filters name files of the projects vitest.config.ts declares.',
    )
    const misses: Array<TestSpecification> = []
    const notes: Array<string> = []
    /** The key each missed file would be stored under, and the closure it covers. */
    const planned = new Map<string, { readonly key: string; readonly deps: ReadonlyArray<string> }>()
    /** The imports a fallback manifest already lists: a new pass only adds to them (see `importedFiles`). */
    const recorded = new Map<string, ReadonlyArray<string>>()
    let hits = 0
    const manifestKeyOf = (specification: TestSpecification) =>
      digest(['vitest manifest', global, specification.project.name, relative(specification.moduleId), tree.get(relative(specification.moduleId)) ?? 'missing'])
    const fallbackResultKeyOf = (manifestKey: string, deps: ReadonlyArray<string>) =>
      digest(['vitest result', manifestKey, ...deps.map(file => `${file} ${tree.get(file) ?? 'missing'}`)])
    yield* Effect.forEach(
      specifications,
      specification =>
        Effect.gen(function* () {
          if (!input.cacheable.includes(specification.project.name) || !input.context.read) return misses.push(specification)
          const file = relative(specification.moduleId)
          const modules = Option.getOrUndefined(record)?.files.get(file)
          if (modules !== undefined) {
            const key = yield* closureKeyOf({ file, tree, modules, trace: Option.getOrUndefined(traces)?.get(file), project, links, listing })
            if (Option.isSome(key)) {
              const found = yield* Stores.lookup({ stores: input.context.stores, key: key.value, trust: input.context.trust, trusted: input.context.trusted })
              if (Option.isSome(found)) return hits++
              planned.set(specification.moduleId, { key: key.value, deps: modules })
            }
            // A file whose closure cannot be keyed is run, and nothing is stored for it: no record names what it covers.
            return misses.push(specification)
          }
          // No record names this file: the whole-tree fallback, provided by a manifest whose deps it then keys on.
          const manifestKey = yield* manifestKeyOf(specification)
          const manifest = yield* Stores.lookup({ stores: input.context.stores, key: manifestKey, trust: input.context.trust, trusted: input.context.trusted })
          if (Option.isNone(manifest)) return misses.push(specification)
          recorded.set(specification.moduleId, manifest.value.entry.deps ?? [])
          const resultKey = yield* fallbackResultKeyOf(manifestKey, manifest.value.entry.deps ?? [])
          const result = yield* Stores.lookup({ stores: input.context.stores, key: resultKey, trust: input.context.trust, trusted: input.context.trusted })
          if (Option.isSome(result)) hits++
          else misses.push(specification)
        }),
      { concurrency: 16, discard: true },
    )
    const missFiles = misses.map(specification => relative(specification.moduleId))
    if (input.plan === true) {
      return {
        files: specifications.length,
        hits,
        ran: 0,
        ranFiles: [],
        missFiles,
        failed: [],
        unhandled: 0,
        stored: 0,
        millis: (yield* Clock.currentTimeMillis) - started,
        notes,
      } satisfies VitestOutcome
    }
    const run =
      misses.length === 0
        ? { testModules: [], unhandledErrors: [] }
        : yield* vitestCall(
            'running the missed test files',
            () => vitest.runTestSpecifications(misses),
            'A test file crashed the runner itself: run it alone with `pnpm exec vitest run <file>` to see why.',
          )
    const unhandled = run.unhandledErrors.length
    const failed: Array<string> = []
    let stored = 0
    const after = yield* readTree(cwd)
    const afterLinks = yield* linksOf({ cwd, tree: after })
    const afterProject = yield* projectOf(after, Option.getOrUndefined(record))
    const projectMoved = afterProject !== project
    const globalMoved = (yield* fallbackKey({ tree: after, cwd, environment: input.context.environment })) !== global
    if (projectMoved) notes.push('the project config or its global setup changed while the tests ran: nothing from this run was cached')
    if (globalMoved) notes.push('global inputs changed while the tests ran: nothing from this run was cached')
    for (const module of run.testModules) {
      const file = relative(module.moduleId)
      if (module.state() !== 'passed') {
        if (module.state() === 'failed') failed.push(file)
        continue
      }
      if (unhandled > 0 || projectMoved || globalMoved || !input.cacheable.includes(module.project.name)) continue
      if (flaky(module)) {
        notes.push(`${file}: passed after a retry, not cached`)
        continue
      }
      const at = new Date().toISOString()
      const millis = module.diagnostic().duration
      const plannedKey = planned.get(module.moduleId)
      if (plannedKey !== undefined) {
        // A recorded file: its pass names this closure, and only a closure that did not move while it ran may store one.
        const key = yield* closureKeyOf({
          file,
          tree: after,
          modules: plannedKey.deps,
          trace: Option.getOrUndefined(traces)?.get(file),
          project: afterProject,
          links: afterLinks,
          listing: listingOf(after),
        })
        if (Option.getOrUndefined(key) !== plannedKey.key) {
          notes.push(`${file}: its inputs changed while it ran, not cached`)
          continue
        }
        yield* store({
          context: input.context,
          entry: { version: 1, key: plannedKey.key, task: `vitest ${file}`, ok: true, millis, at, log: '', deps: [...plannedKey.deps] },
        })
        stored++
        continue
      }
      const deps = importedFiles({ module, cwd })
      if (deps === undefined || deps.some(dep => !tree.has(dep))) {
        notes.push(`${file}: imports a file git does not track or the graph lost it, not cached`)
        continue
      }
      if ([file, ...deps].some(dep => after.get(dep) !== tree.get(dep))) {
        notes.push(`${file}: an input changed while it ran, not cached`)
        continue
      }
      const specification = misses.find(candidate => candidate.moduleId === module.moduleId && candidate.project.name === module.project.name)
      if (specification === undefined) continue
      const manifestKey = yield* manifestKeyOf(specification)
      const sorted = [...new Set([file, ...deps, ...(recorded.get(module.moduleId) ?? [])])].sort()
      const resultKey = yield* fallbackResultKeyOf(manifestKey, sorted)
      yield* store({
        context: input.context,
        entry: { version: 1, key: manifestKey, task: `vitest-manifest ${file}`, ok: true, millis, at, log: '', deps: sorted },
      })
      yield* store({ context: input.context, entry: { version: 1, key: resultKey, task: `vitest ${file}`, ok: true, millis, at, log: '' } })
      stored++
    }

    if (unhandled > 0) notes.push(`${unhandled} unhandled error(s): nothing from this run was cached`)
    return {
      files: specifications.length,
      hits,
      ran: misses.length,
      ranFiles: misses.slice(0, 15).map(specification => relative(specification.moduleId)),
      missFiles,
      failed,
      unhandled,
      stored,
      millis: (yield* Clock.currentTimeMillis) - started,
      notes,
    } satisfies VitestOutcome
  }).pipe(Effect.ensuring(Effect.promise(() => vitest.close())))
})

/** One unit's line in a typecheck report: what it was keyed by, and where its pass was served from when it did not run. */
interface TypecheckUnitOutcome {
  readonly unit: string
  readonly key: string
  readonly hit: string | undefined
}

export interface TypecheckOutcome {
  readonly task: 'typecheck'
  readonly units: ReadonlyArray<TypecheckUnitOutcome>
  readonly ok: boolean
  readonly millis: number
  readonly detail: string
}

/**
 * Typecheck per unit: a workspace package is skipped when its own sources and its dependencies' sources did not move,
 * and the units that did move run through one `tsrs` invocation, so a landing pays for what it changed instead of the
 * whole repository. A checkout whose tsrs wrote nothing is asked again from scratch; a red run stores nothing.
 */
export const runTypecheck = Effect.fn('cache typecheck run')(function* (input: {
  readonly context: CacheContext
  /** Plan only: report the units that would run, and run nothing. */
  readonly plan?: boolean
}) {
  const started = yield* Clock.currentTimeMillis
  const cwd = input.context.cwd
  // A machine with no store it could read back (no signer, no remote) keeps what the check did before this cache: its own
  // gate cache over the affected packages. Enumerating the units would only run a whole-repository tsrs for nothing
  // (measured: 237 s on cachyos against the affected run it replaces).
  const readable = input.context.signer !== undefined || input.context.stores.length > 1
  if (!readable && input.plan !== true) {
    const result = yield* Gates.runCommand({ command: 'node', args: ['tooling/typecheck/main.ts'], cwd, timeout: '1800 seconds' })
    const ok = result.code === 0 && !result.timedOut
    const output = `${result.stdout}\n${result.stderr}`.trim()
    return {
      task: 'typecheck',
      units: [],
      ok,
      millis: (yield* Clock.currentTimeMillis) - started,
      detail: ok ? 'no result store on this machine: the affected typecheck ran as before' : output,
    }
  }
  const tree = yield* readTree(cwd)
  const units = yield* unitsOf({ root: cwd, tree })
  const toolchain = typecheckToolchain({ tree, toolchain: yield* toolchainOf(cwd) })
  const outcomes: Array<TypecheckUnitOutcome> = []
  const misses: Array<{ readonly unit: TypecheckUnit; readonly key: string }> = []
  // A lookup verifies an Ed25519 signature per entry, and 231 units are 231 verifications: 25 s in sequence, under 1 s
  // at this width (measured on cachyos, 2026-12-08). The report is sorted back into unit order below.
  const checked = yield* Effect.forEach(
    units,
    unit =>
      Effect.gen(function* () {
        const key = yield* unitKey({ unit, tree, toolchain })
        const found = input.context.read
          ? yield* Stores.lookup({ stores: input.context.stores, key, trust: input.context.trust, trusted: input.context.trusted })
          : Option.none()

        return { unit, key, hit: Option.isSome(found) ? found.value.from : undefined }
      }),
    { concurrency: 16 },
  )
  for (const entry of checked.toSorted((left, right) => (left.unit.label < right.unit.label ? -1 : 1))) {
    outcomes.push({ unit: entry.unit.label, key: entry.key, hit: entry.hit })
    if (entry.hit === undefined) misses.push({ unit: entry.unit, key: entry.key })
  }
  const skipped = (ok: boolean, detail: string): TypecheckOutcome => ({
    task: 'typecheck',
    units: outcomes,
    ok,
    millis: 0,
    detail,
  })
  if (input.plan === true) return skipped(true, `${misses.length} of ${units.length} units would run`)
  const include = [...new Set(misses.flatMap(miss => miss.unit.include))].sort()
  if (misses.length === 0) {
    return { task: 'typecheck', units: outcomes, ok: true, millis: (yield* Clock.currentTimeMillis) - started, detail: `${units.length} units served` }
  }
  // This machine can store or read a pass, so the units that did not move are served and the rest run together.
  const args = ['tooling/typecheck/main.ts', '--include', include.join(','), '--no-cache']
  const result = yield* Gates.runCommand({ command: 'node', args, cwd, timeout: '1800 seconds' })
  const ok = result.code === 0 && !result.timedOut
  const millis = (yield* Clock.currentTimeMillis) - started
  if (!ok) return { task: 'typecheck', units: outcomes, ok, millis, detail: `${result.stdout}\n${result.stderr}`.trim() }
  if (input.context.signer !== undefined) {
    const at = new Date().toISOString()
    for (const miss of misses)
      yield* store({ context: input.context, entry: { version: 1, key: miss.key, task: `typecheck ${miss.unit.id}`, ok: true, millis, at, log: '' } })
  }

  return { task: 'typecheck', units: outcomes, ok, millis, detail: `${misses.length} of ${units.length} units ran` }
})
