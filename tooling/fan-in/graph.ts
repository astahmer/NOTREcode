import { Array, Effect, Option, Predicate, Schema } from 'effect'
import { Tree } from '../composition/tree.ts'
import { edges, ImportScan } from '../tree-rules/rules/imports.ts'
import type { TreeReading } from '../tree-rules/tree.ts'

/**
 * The static import graph of the tree and each module's transitive fan-in in the `unit` test files: how many of them load
 * it, directly or through any chain of value imports. Recomputed from the sources on every run, so a new test file, a new
 * edge or a rename counts the moment it exists, with no recorded run behind it.
 */

/** One source file, with the repository-relative path its imports resolve from. */
export interface SourceFile {
  readonly path: string
  readonly text: string
}

/** One workspace package: its directory, its name and its `exports` map, subpath (`.`, `./hash`, `./cli/*`) to a file. */
export interface WorkspacePackage {
  readonly directory: string
  readonly name: string
  readonly exports: ReadonlyMap<string, string>
}

/** The directories the workspace keeps sources in. */
const sourceRoots = ['apps', 'packages', 'plugins', 'tooling', 'deploy', 'poc', 'docs', 'verification'] as const

/**
 * The `unit` project's files, as `vitest.config.ts` collects them: every `*.test.ts` under a test directory of these
 * roots, but a `*.system.test.ts` and the two proof-of-concept directories the `system` project owns.
 */
const unitInclude = [
  /^packages\/[^/]+\/test\/.+\.test\.ts$/u,
  /^plugins\/[^/]+\/test\/.+\.test\.ts$/u,
  /^apps\/[^/]+\/test\/.+\.test\.ts$/u,
  /^deploy\/test\/.+\.test\.ts$/u,
  /^poc\/[^/]+\/test\/.+\.test\.ts$/u,
  /^docs\/test\/.+\.test\.ts$/u,
  /^docs\/guide\/[^/]+\/test\/.+\.test\.ts$/u,
  /^tooling\/[^/]+\/test\/.+\.test\.ts$/u,
  /^verification\/test\/.+\.test\.ts$/u,
]
const unitExclude = [/\.system\.test\.ts$/u, /^poc\/interop\/test\//u, /^poc\/machine-home-handoff\/test\//u]

const isUnitTest = (path: string): boolean => unitInclude.some(pattern => pattern.test(path)) && !unitExclude.some(pattern => pattern.test(path))

/**
 * `vitest.config.ts`'s `setupFiles`: every unit file loads them before its own imports. `tooling/vitest/database-template.ts`
 * is left out: it imports a module of types and one empty object, and storage only in a file that boots a runtime, which
 * loads storage anyway.
 */
const setupFiles: ReadonlyArray<string> = ['tooling/vitest/reset-url.ts']

const isModule = (path: string): boolean => /\.tsx?$/u.test(path) && !path.endsWith('.d.ts')

/**
 * Whether a literal `import('./x')` counts as an edge. It is `true` in the guard: an app that boots on a plugin loader table
 * runs the table, so every module it names can load in a unit file that boots; `verification/bench/fan-in/README.md`
 * measures that against Vitest's own dependency record, and the eager-only model misses 5,265 of 9,114 real loads.
 */
interface GraphOptions {
  readonly lazy?: boolean | undefined
}

const normalize = (segments: ReadonlyArray<string>): string => {
  const out: Array<string> = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') out.pop()
    else out.push(segment)
  }
  return out.join('/')
}

const joinPath = (directory: string, relative: string) => normalize([...directory.split('/'), ...relative.split('/')])

const directoryOf = (path: string) => path.split('/').slice(0, -1).join('/')

/** The module a file path names, trying the extensions a TypeScript import may leave out or spell as `.js`. */
const existing = (options: { readonly path: string; readonly modules: ReadonlySet<string> }): string | undefined =>
  [options.path, options.path.replace(/\.js$/u, '.ts'), `${options.path}.ts`, `${options.path}.tsx`, `${options.path}/index.ts`].find(candidate =>
    options.modules.has(candidate),
  )

/** `@notrecode/kernel/hash` → the package and `./hash`. The longest matching name wins (`@a/b` before `@a`). */
const packageFor = (options: { readonly specifier: string; readonly packages: ReadonlyArray<WorkspacePackage> }) =>
  options.packages.find(entry => options.specifier === entry.name || options.specifier.startsWith(`${entry.name}/`))

/** One `exports` subpath, exact first, then the `*` patterns (`./cli/*` → `./src/cli/*.ts`). */
const exportTarget = (options: { readonly entry: WorkspacePackage; readonly subpath: string }): string | undefined => {
  const exact = options.entry.exports.get(options.subpath)
  if (exact !== undefined) return exact
  for (const [key, target] of options.entry.exports) {
    const star = key.indexOf('*')
    if (star === -1) continue
    const prefix = key.slice(0, star)
    const suffix = key.slice(star + 1)
    if (options.subpath.startsWith(prefix) && options.subpath.endsWith(suffix) && options.subpath.length >= key.length - 1)
      return target.replace('*', options.subpath.slice(prefix.length, options.subpath.length - suffix.length))
  }
  return undefined
}

/** Where one specifier of one file lands in the tree, or `undefined` for an installed package or a non-module file. */
const resolveSpecifier = (options: {
  readonly from: string
  readonly specifier: string
  readonly modules: ReadonlySet<string>
  readonly packages: ReadonlyArray<WorkspacePackage>
}): string | undefined => {
  if (options.specifier.startsWith('.')) return existing({ path: joinPath(directoryOf(options.from), options.specifier), modules: options.modules })
  const entry = packageFor(options)
  if (entry === undefined) return undefined
  const subpath = options.specifier === entry.name ? '.' : `.${options.specifier.slice(entry.name.length)}`
  const target = exportTarget({ entry, subpath })
  return target === undefined ? undefined : existing({ path: joinPath(entry.directory, target), modules: options.modules })
}

/** The graph: module index by path, and each module's value imports by index. */
export interface ImportGraph {
  readonly modules: ReadonlyArray<string>
  readonly index: ReadonlyMap<string, number>
  readonly imports: ReadonlyArray<ReadonlyArray<number>>
  readonly tests: ReadonlyArray<number>
  readonly setup: ReadonlyArray<number>
}

/** The graph of a set of modules and the specifiers each one loads. */
const linkGraph = (options: {
  readonly files: ReadonlyArray<{ readonly path: string; readonly specifiers: ReadonlyArray<string> }>
  readonly packages: ReadonlyArray<WorkspacePackage>
  readonly setup?: ReadonlyArray<string> | undefined
}): ImportGraph => {
  const modules = options.files.map(file => file.path)
  const index = new Map(modules.map((path, at) => [path, at] as const))
  const known = new Set(modules)
  const packages = options.packages.toSorted((left, right) => right.name.length - left.name.length)
  const imports = options.files.map(file => [
    ...new Set(
      file.specifiers
        .map(specifier => resolveSpecifier({ from: file.path, specifier, modules: known, packages }))
        .flatMap(target => (target === undefined || target === file.path ? [] : [index.get(target) ?? -1]))
        .filter(at => at >= 0),
    ),
  ])

  return {
    modules,
    index,
    imports,
    tests: modules.flatMap((path, at) => (isUnitTest(path) ? [at] : [])),
    setup: (options.setup ?? setupFiles).flatMap(path => (index.has(path) ? [index.get(path) ?? 0] : [])),
  }
}

/** The graph of a set of files: pure, so a fixture builds one from strings. */
const buildGraph = (options: {
  readonly files: ReadonlyArray<SourceFile>
  readonly packages: ReadonlyArray<WorkspacePackage>
  readonly setup?: ReadonlyArray<string>
  readonly lazy?: boolean | undefined
}): ImportGraph => {
  const lazy = options.lazy ?? true
  const files = options.files.map(file => ({ path: file.path, specifiers: ImportScan.edges(file, { lazy }) }))
  return linkGraph({ files, packages: options.packages, setup: options.setup })
}

/** Every module one unit file loads, itself excluded: its imports' closure plus the setup files' closure. */
const closureOf = (options: {
  readonly graph: ImportGraph
  readonly test: number
  readonly seen: Int32Array
  readonly stamp: number
}): ReadonlyArray<number> => {
  const reached: Array<number> = []
  const stack = [options.test, ...options.graph.setup]
  options.seen[options.test] = options.stamp
  for (const start of options.graph.setup) {
    if (options.seen[start] === options.stamp) continue
    options.seen[start] = options.stamp
    reached.push(start)
  }
  while (Array.isReadonlyArrayNonEmpty(stack)) {
    const at = stack.pop() ?? 0
    for (const next of options.graph.imports[at] ?? []) {
      if (options.seen[next] === options.stamp) continue
      options.seen[next] = options.stamp
      reached.push(next)
      stack.push(next)
    }
  }
  return reached
}

/** Each module's transitive fan-in: how many unit test files load it. A unit file is never counted as its own loader. */
export interface FanInCounts {
  readonly byModule: ReadonlyMap<string, number>
  /** How many unit test files the tree holds. */
  readonly tests: number
  /** The modules one unit test file loads, on average: what the whole suite reloads per changed hub. */
  readonly meanClosure: number
}

const countFanIn = (graph: ImportGraph): FanInCounts => {
  const counts = new Int32Array(graph.modules.length)
  const seen = new Int32Array(graph.modules.length).fill(-1)
  let total = 0
  graph.tests.forEach((test, stamp) => {
    const reached = closureOf({ graph, test, seen, stamp })
    total += reached.length
    for (const at of reached) counts[at] = (counts[at] ?? 0) + 1
  })
  const byModule = new Map<string, number>()
  graph.modules.forEach((path, at) => {
    const count = counts[at] ?? 0
    if (count > 0) byModule.set(path, count)
  })

  return { byModule, tests: graph.tests.length, meanClosure: Array.isReadonlyArrayEmpty(graph.tests) ? 0 : total / graph.tests.length }
}

/** One shortest import chain from a unit test file to a module: what a failing guard prints so the edge is findable. */
const chainTo = (options: { readonly graph: ImportGraph; readonly module: string }): ReadonlyArray<string> => {
  const target = options.graph.index.get(options.module)
  if (target === undefined) return []
  const parent = new Int32Array(options.graph.modules.length).fill(-2)
  const queue: Array<number> = []
  for (const test of options.graph.tests) {
    parent[test] = -1
    queue.push(test)
  }
  for (let head = 0; head < queue.length; head++) {
    const at = queue[head] ?? 0
    if (at === target && !options.graph.tests.includes(target)) break
    for (const next of options.graph.imports[at] ?? []) {
      if (parent[next] !== -2) continue
      parent[next] = at
      queue.push(next)
    }
  }
  if (parent[target] === -2 || parent[target] === -1) return []
  const chain: Array<string> = []
  for (let at = target; at !== -1; at = parent[at] ?? -1) chain.unshift(options.graph.modules[at] ?? '')
  return chain
}

/** A conditional export (`{ types, default }`) names its runtime file under `import` or `default`. */
const ExportTarget = Schema.Union([Schema.String, Schema.Struct({ import: Schema.optionalKey(Schema.String), default: Schema.optionalKey(Schema.String) })])

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    exports: Schema.optionalKey(Schema.Union([Schema.String, Schema.Record(Schema.String, ExportTarget)])),
  }),
)

const runtimeTarget = (target: typeof ExportTarget.Type): string | undefined => (Predicate.isString(target) ? target : (target.import ?? target.default))

/** Every workspace package under the source roots, with the exports a bare specifier resolves through. */
const workspacePackages = Effect.fn('fan-in packages')(function* (root: string) {
  const manifests = yield* Effect.forEach(sourceRoots, directory => Tree.files({ root, directory, keep: path => path.endsWith('/package.json') }))
  const files = yield* Tree.read({ root, paths: manifests.flat() })
  const decoded = yield* Effect.forEach(files, file =>
    Effect.map(Schema.decodeUnknownEffect(Manifest)(file.text).pipe(Effect.option), manifest => ({ file, manifest })),
  )

  return decoded.flatMap(({ file, manifest }): ReadonlyArray<WorkspacePackage> => {
    if (Option.isNone(manifest) || manifest.value.name === undefined) return []
    const exports = manifest.value.exports
    const entries: ReadonlyArray<readonly [string, typeof ExportTarget.Type]> =
      exports === undefined ? [] : Predicate.isString(exports) ? [['.', exports]] : Object.entries(exports)
    const map = new Map(
      entries.flatMap(([key, value]) => {
        const target = runtimeTarget(value)
        return target === undefined ? [] : [[key, target] as const]
      }),
    )
    return [{ directory: directoryOf(file.path), name: manifest.value.name, exports: map }]
  })
})

/** The graph of the tree under `root`, read from disk now. */
const treeGraph = Effect.fn('fan-in graph')(function* (root: string, options: GraphOptions = {}) {
  const [paths, packages] = yield* Effect.all([
    Effect.forEach(sourceRoots, directory => Tree.files({ root, directory, keep: isModule })),
    workspacePackages(root),
  ])
  const files = yield* Tree.read({ root, paths: paths.flat() })

  return buildGraph({ files, packages, lazy: options.lazy })
})

/**
 * Every module `entry` loads, itself included, over the same edges as the graph. Only the files it reaches are read, so
 * one entry's closure does not parse the whole tree. Empty when the tree has no such file.
 */
const entryClosure = Effect.fn('fan-in entry closure')(function* (options: { readonly root: string; readonly entry: string }) {
  const { root, entry } = options
  const [paths, found] = yield* Effect.all([Effect.forEach(sourceRoots, directory => Tree.files({ root, directory, keep: isModule })), workspacePackages(root)])
  const modules = new Set(paths.flat())
  const packages = found.toSorted((left, right) => right.name.length - left.name.length)
  const reached = new Set(modules.has(entry) ? [entry] : [])
  let next: ReadonlyArray<string> = [...reached]
  while (Array.isReadonlyArrayNonEmpty(next)) {
    const before = reached.size
    for (const file of yield* Tree.read({ root, paths: next }))
      for (const specifier of ImportScan.edges(file, { lazy: true })) {
        const target = resolveSpecifier({ from: file.path, specifier, modules, packages })
        if (target !== undefined) reached.add(target)
      }
    next = [...reached].slice(before)
  }

  return [...reached]
})

/** The graph of a tree the shared pass already read (`tooling/tree-rules`). */
const readingGraph = Effect.fn('fan-in reading graph')(function* (options: { readonly root: string; readonly tree: TreeReading }) {
  const found = options.tree.factsOf(edges)
  const files = options.tree.readBy(edges).map(path => ({ path, specifiers: found.get(path) ?? [] }))
  return linkGraph({ files, packages: yield* workspacePackages(options.root) })
})

/** Reading the tree as an import graph, and counting what each unit test file loads. */
export class FanInGraph {
  static readonly tree = treeGraph
  static readonly reading = readingGraph
  static readonly closure = entryClosure
  static readonly build = buildGraph
  static readonly count = countFanIn
  static readonly chainTo = chainTo
  static readonly resolve = resolveSpecifier
  static readonly isUnitTest = isUnitTest
}
