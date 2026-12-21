import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Console, Effect, FileSystem, Path, Schema, Stdio } from 'effect'
import { parse, parseSync, Visitor } from 'oxc-parser'
import { Frozen, type Offenders } from './frozen.ts'
import { CompositionImports, type PluginPackage, type SourceFile } from './imports.ts'
import { Tree } from './tree.ts'
import { CompositionWorkspace } from './workspace.ts'
import { PluginImports } from '../plugin-boundaries/imports.ts'
import { FanInGraph } from '../fan-in/graph.ts'
import { FanInGuard } from '../fan-in/guard.ts'

/**
 * The composition guards of plans/work (wave 0, G1–G15): each one reads the tree, finds today's offenders of one
 * dependency rule and compares them with its frozen list `test/<id>.allow.json`, which may only shrink. A new offender
 * fails, and so does a frozen one that stopped offending: `node tooling/composition/guards.ts --write [id…]` rewrites the
 * lists from the tree.
 */
type Requirements = FileSystem.FileSystem | Path.Path

export interface Guard {
  readonly id: string
  /** The plan's row, `G1`. */
  readonly row: string
  readonly rule: string
  /** A counted guard freezes a number per key; a list guard freezes the keys. */
  readonly counted: boolean
  readonly scan: (root: string) => Effect.Effect<Offenders, unknown, Requirements>
  /**
   * A guard whose list is not judged key by key against the scan (G15 compares shares of a suite that grows) judges
   * itself; `found` is what `--write` freezes.
   */
  readonly judge?: (options: { readonly root: string; readonly frozen: Offenders }) => Effect.Effect<Verdict, unknown, Requirements>
}

interface Verdict {
  readonly found: Offenders
  readonly grown: ReadonlyArray<string>
  readonly stale: ReadonlyArray<string>
}

const isSource = (path: string) => /\.tsx?$/u.test(path) && !path.endsWith('.d.ts')

const tally = (keys: ReadonlyArray<string>): Offenders => {
  const counts = new Map<string, number>()
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  return counts
}

/** Every source of `apps/*\/src` but the generated tables (`*.gen.ts`), which the integrator regenerates. */
const appSources = Effect.fn('composition app sources')(function* (root: string) {
  const apps = yield* Tree.directories({ root, directory: 'apps' })
  const paths = yield* Effect.forEach(apps, app => Tree.files({ root, directory: `${app}/src`, keep: path => isSource(path) && !path.endsWith('.gen.ts') }))

  return yield* Tree.read({ root, paths: paths.flat() })
})

const pluginNamed = (specifier: string, plugins: ReadonlyArray<PluginPackage>): PluginPackage | undefined =>
  plugins.find(plugin => specifier === plugin.name || specifier.startsWith(`${plugin.name}/`))

/** G1: the value imports of a plugin package one app file writes (a type-only import loads nothing). */
const pluginValueImports = (options: { readonly file: SourceFile; readonly plugins: ReadonlyArray<PluginPackage> }) =>
  CompositionImports.declarations(options.file).filter(declared => !declared.typeOnly && pluginNamed(declared.specifier, options.plugins) !== undefined)

/** The operation ids plugins define (`defineOperation({ id: 'starters.list'`): what an app may only reach through a registry. */
const pluginOperationIds = Effect.fn('composition plugin operation ids')(function* (root: string) {
  const paths = yield* Tree.files({ root, directory: 'plugins', keep: path => isSource(path) && path.includes('/src/') })
  const files = yield* Tree.read({ root, paths })

  return new Set(files.flatMap(file => [...file.text.matchAll(/defineOperation\(\s*\{\s*id:\s*['"]([^'"]+)['"]/gu)].map(match => match[1] ?? '')))
})

/** Every string literal one file writes but its import sources: what G2 and G8 look for names in. */
const stringLiterals = (file: SourceFile): ReadonlyArray<string> => {
  const sources = new Set<number>()
  const literals: globalThis.Array<{ readonly start: number; readonly value: string }> = []
  const parsed = parseSync(file.path, file.text, { lang: file.path.endsWith('x') ? 'tsx' : 'ts' })
  new Visitor({
    ImportDeclaration: node => void sources.add(node.source.start),
    ExportNamedDeclaration: node => void (node.source === null ? undefined : sources.add(node.source.start)),
    ExportAllDeclaration: node => void sources.add(node.source.start),
    ImportExpression: node => void sources.add(node.source.start),
    Literal: node => {
      if (typeof node.value === 'string') literals.push({ start: node.start, value: node.value })
    },
  }).visit(parsed.program)
  return literals.filter(literal => !sources.has(literal.start)).map(literal => literal.value)
}

/** G2: a plugin package specifier or a plugin operation id written as a string in an app file. */
const pluginNameLiterals = (options: { readonly file: SourceFile; readonly plugins: ReadonlyArray<PluginPackage>; readonly operations: ReadonlySet<string> }) =>
  stringLiterals(options.file).filter(value => options.operations.has(value) || pluginNamed(value, options.plugins) !== undefined)

const PackageManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    exports: Schema.optionalKey(Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Json)])),
    dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    peerDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    optionalDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    /** `notrecode.extends`: the subpaths a plugin documents for other plugins to import beside its contract. */
    notrecode: Schema.optionalKey(Schema.Struct({ extends: Schema.optionalKey(Schema.Array(Schema.String)) })),
  }),
)
type PackageManifest = typeof PackageManifest.Type

/** Every manifest of `<root>/<group>/*`, by its directory. A directory without one is not a package. */
const manifestsOf = Effect.fn('composition manifests')(function* (options: { readonly root: string; readonly group: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directories = yield* Tree.directories({ root: options.root, directory: options.group })
  const manifests = yield* Effect.forEach(directories, directory =>
    Effect.gen(function* () {
      const file = path.join(options.root, directory, 'package.json')
      if (!(yield* fs.exists(file))) return []

      return [{ directory, manifest: yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(PackageManifest))) }]
    }),
  )

  return manifests.flat()
})

const declaredDependencies = (
  manifest: PackageManifest,
  sections: ReadonlyArray<'dependencies' | 'devDependencies' | 'peerDependencies' | 'optionalDependencies'>,
) => [...new Set(sections.flatMap(section => Object.keys(manifest[section] ?? {})))].toSorted()

const runtimeSections = ['dependencies', 'peerDependencies', 'optionalDependencies'] as const
const allSections = [...runtimeSections, 'devDependencies'] as const

/** G10: the comment-only line runs of one file longer than `limit`, as their first line numbers. */
const longCommentBlocks = (options: { readonly text: string; readonly limit: number }): ReadonlyArray<number> => {
  const found: globalThis.Array<number> = []
  let inBlock = false
  let runStart = 0
  let runLength = 0
  const close = () => {
    if (runLength > options.limit) found.push(runStart)
    runLength = 0
  }
  options.text.split('\n').forEach((raw, index) => {
    const line = raw.trim()
    const comment = inBlock || line.startsWith('//') || line.startsWith('/*')
    if (line.startsWith('/*')) inBlock = !line.includes('*/', 2)
    else if (inBlock && line.includes('*/')) inBlock = false
    if (!comment || line === '') return close()
    if (runLength === 0) runStart = index + 1
    runLength++
  })
  close()
  return found
}

const roots = ['apps', 'packages', 'plugins', 'tooling'] as const

/** `plugins` for `plugins/runs/src/x.ts`: the root a repository path sits in, when it is one of the four. */
const rootOf = (path: string): string | undefined => {
  const [root] = path.split('/')
  return roots.find(candidate => candidate === root)
}

const resolveRelative = (from: string, specifier: string): string => {
  const base = from.split('/').slice(0, -1)
  for (const segment of specifier.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') base.pop()
    else base.push(segment)
  }
  return base.join('/')
}

/**
 * G12: the relative specifiers one file writes that leave its root for another of the four (`../../../tooling/…` from a
 * plugin). A relative path from one plugin into another is the plugin-boundaries check's business.
 *
 * The parse is the guard's whole cost (3 100 files at ~2 ms each), so it goes through oxc's async parser: it runs on the
 * thread pool, so the files parse side by side instead of one after another on this thread.
 */
const crossRootImports = Effect.fn('composition cross-root imports')(function* (file: SourceFile) {
  if (!/['"]\.\.\//u.test(file.text)) return []
  const own = rootOf(file.path)
  const starts: globalThis.Array<string> = []
  const parsed = yield* Effect.promise(() => parse(file.path, file.text, { lang: file.path.endsWith('x') ? 'tsx' : 'ts' }))
  const record = (source: { readonly value?: unknown } | null | undefined) => {
    if (typeof source?.value === 'string' && source.value.startsWith('../')) starts.push(source.value)
  }
  new Visitor({
    ImportDeclaration: node => record(node.source),
    ExportNamedDeclaration: node => record(node.source),
    ExportAllDeclaration: node => record(node.source),
    ImportExpression: node => {
      if (node.source.type === 'Literal') record(node.source)
    },
  }).visit(parsed.program)

  return starts.filter(specifier => {
    const reached = rootOf(resolveRelative(file.path, specifier))
    return reached !== undefined && reached !== own
  })
})

const systemBoot = /\b(?:openSession|startServe)\(|\bchromium\.launch\(/gu

/** G1 */
const appsNoPlugin: Guard = {
  id: 'apps-no-plugin',
  row: 'G1',
  rule: 'apps/*/src (not *.gen.ts) has no value import of a plugin package: reach it through the kernel or a contribution',
  counted: true,
  scan: root =>
    Effect.gen(function* () {
      const [files, plugins] = yield* Effect.all([appSources(root), CompositionWorkspace.packages(root)])

      return tally(files.flatMap(file => pluginValueImports({ file, plugins }).map(() => file.path)))
    }),
}

/** G2 */
const appsNoPluginLiterals: Guard = {
  id: 'apps-no-plugin-literals',
  row: 'G2',
  rule: 'apps/*/src writes no plugin package specifier or plugin operation id as a string: read it from the registry',
  counted: true,
  scan: root =>
    Effect.gen(function* () {
      const [files, plugins, operations] = yield* Effect.all([appSources(root), CompositionWorkspace.packages(root), pluginOperationIds(root)])

      return tally(files.flatMap(file => pluginNameLiterals({ file, plugins, operations }).map(() => file.path)))
    }),
}

/** G3 */
const packagesNoPlugin: Guard = {
  id: 'packages-no-plugin',
  row: 'G3',
  rule: 'packages/*/package.json depends on no plugin package: a library never needs a plugin',
  counted: false,
  scan: root =>
    Effect.gen(function* () {
      const [packages, plugins] = yield* Effect.all([manifestsOf({ root, group: 'packages' }), CompositionWorkspace.packages(root)])
      const names = new Set(plugins.map(plugin => plugin.name))

      return tally(
        packages.flatMap(entry =>
          declaredDependencies(entry.manifest, allSections)
            .filter(name => names.has(name))
            .map(name => `${entry.directory} → ${name}`),
        ),
      )
    }),
}

/** G5 */
const noRawUi: Guard = {
  id: 'no-raw-ui',
  row: 'G5',
  rule: 'no hand-written *.html or *.js under plugins/*/ui or packages/*/ui: a view is an Effect UI island',
  counted: false,
  scan: root =>
    Effect.gen(function* () {
      const groups = yield* Effect.all([Tree.directories({ root, directory: 'plugins' }), Tree.directories({ root, directory: 'packages' })])
      const files = yield* Effect.forEach(groups.flat(), directory =>
        Tree.files({ root, directory: `${directory}/ui`, keep: path => /\.(?:html|js)$/u.test(path) }),
      )

      return tally(files.flat())
    }),
}

/** G5, second half */
const noFrameSource: Guard = {
  id: 'no-frame-source',
  row: 'G5',
  rule: 'no first-party contribution uses a `Frame` source (a page in a sandboxed iframe): ship an Effect UI island',
  counted: true,
  scan: root =>
    Effect.gen(function* () {
      const paths = yield* Tree.files({ root, directory: 'plugins', keep: path => isSource(path) && path.includes('/src/') })
      const files = yield* Tree.read({ root, paths })

      return tally(files.flatMap(file => [...file.text.matchAll(/_tag:\s*['"]Frame['"]/gu)].map(() => file.path)))
    }),
}

/** G6 */
const pluginShellDeps: Guard = {
  id: 'plugin-shell-deps',
  row: 'G6',
  rule: 'no plugin package.json depends on @notrecode/docklayout or a shell app package (apps/*)',
  counted: false,
  scan: root =>
    Effect.gen(function* () {
      const [plugins, apps] = yield* Effect.all([manifestsOf({ root, group: 'plugins' }), manifestsOf({ root, group: 'apps' })])
      const shell = new Set(['@notrecode/docklayout', ...apps.map(app => app.manifest.name)])

      return tally(
        plugins.flatMap(entry =>
          declaredDependencies(entry.manifest, allSections)
            .filter(name => shell.has(name))
            .map(name => `${entry.directory} → ${name}`),
        ),
      )
    }),
}

/** G7 */
const runtimeBuiltins: Guard = {
  id: 'runtime-builtins',
  row: 'G7',
  rule: 'no packages/runtime/src/*-builtin(s).ts: a plugin’s built-in entry lives in its own src/builtin.ts',
  counted: false,
  scan: root =>
    Effect.map(Tree.files({ root, directory: 'packages/runtime/src', keep: path => /^packages\/runtime\/src\/[^/]+-builtins?\.ts$/u.test(path) }), tally),
}

/** G7, second half */
const pluginsWithoutBuiltin: Guard = {
  id: 'plugins-without-builtin',
  row: 'G7',
  rule: 'every plugin has src/builtin.ts, exported as `./builtin`',
  counted: false,
  scan: root =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const plugins = yield* manifestsOf({ root, group: 'plugins' })
      const missing = yield* Effect.filter(plugins, entry =>
        Effect.map(fs.exists(path.join(root, entry.directory, 'src/builtin.ts')), exists => {
          const exports = entry.manifest.exports
          const exported = typeof exports === 'object' && Object.hasOwn(exports, './builtin')
          return !(exists && exported)
        }),
      )

      return tally(missing.map(entry => entry.directory))
    }),
}

/** G8 */
const exposureIds: Guard = {
  id: 'exposure-ids',
  row: 'G8',
  rule: 'the core exposure tables name no plugin operation id: each plugin declares its own exposure',
  counted: true,
  scan: root =>
    Effect.gen(function* () {
      const [files, operations] = yield* Effect.all([
        Tree.read({ root, paths: ['packages/runtime-contracts/src/exposure-groups.ts'] }),
        pluginOperationIds(root),
      ])

      return tally(
        files.flatMap(file =>
          file.text === ''
            ? []
            : stringLiterals(file)
                .filter(value => operations.has(value))
                .map(() => file.path),
        ),
      )
    }),
}

/** G9 */
const appsDeps: Guard = {
  id: 'apps-deps',
  row: 'G9',
  rule: 'an app declares no more @notrecode/* dependencies than frozen: it composes plugins from a profile',
  counted: true,
  scan: root =>
    Effect.map(manifestsOf({ root, group: 'apps' }), apps =>
      tally(
        apps.flatMap(entry =>
          declaredDependencies(entry.manifest, allSections)
            .filter(name => name.startsWith('@notrecode/'))
            .map(() => entry.directory),
        ),
      ),
    ),
}

/** G10 */
const commentBlocks: Guard = {
  id: 'comment-blocks',
  row: 'G10',
  rule: 'no comment block longer than 40 lines in a src/ file: long prose belongs in the README or the plan',
  counted: true,
  scan: root =>
    Effect.gen(function* () {
      const packages = yield* Effect.forEach(roots, directory => Tree.directories({ root, directory }))
      const paths = yield* Effect.forEach(packages.flat(), directory => Tree.files({ root, directory: `${directory}/src`, keep: isSource }))
      const files = yield* Tree.read({ root, paths: paths.flat() })

      return tally(files.flatMap(file => longCommentBlocks({ text: file.text, limit: 40 }).map(() => file.path)))
    }),
}

/** G12 */
const noCrossRoot: Guard = {
  id: 'no-cross-root',
  row: 'G12',
  rule: 'no relative import crosses from one of apps, packages, plugins, tooling into another: import the package by name',
  counted: false,
  scan: root =>
    Effect.gen(function* () {
      const paths = yield* Effect.forEach(roots, directory => Tree.files({ root, directory, keep: isSource }))
      const files = yield* Tree.read({ root, paths: paths.flat() })
      // One file's own crossing, computed beside its neighbours: the async parser hands the work to the thread pool.
      const found = yield* Effect.forEach(
        files,
        file => Effect.map(crossRootImports(file), specifiers => [...new Set(specifiers)].map(specifier => `${file.path} → ${specifier}`)),
        { concurrency: 12 },
      )

      return tally(found.flat())
    }),
}

/** G4 */
const pluginContractImports: Guard = {
  id: 'plugin-contract-imports',
  row: 'G4',
  rule: 'a plugin imports another plugin only through contracts, settings, config, schemas or a subpath the target lists in notrecode.extends',
  counted: false,
  scan: root =>
    Effect.gen(function* () {
      // A test drives another plugin's real implementation on purpose: only the plugin's own code is judged.
      const paths = yield* Tree.files({ root, directory: 'plugins', keep: path => isSource(path) && !path.split('/').includes('test') })
      const [files, manifests] = yield* Effect.all([Tree.read({ root, paths }), manifestsOf({ root, group: 'plugins' })])
      const packages = manifests.map(entry => ({ directory: entry.directory, name: entry.manifest.name }))
      const extensions = new Map(
        manifests.map(entry => [entry.manifest.name, new Set((entry.manifest.notrecode?.extends ?? []).map(subpath => subpath.replace(/^\.\//u, '')))]),
      )

      return tally(PluginImports.nonContract({ files, plugins: packages, extensions }).map(crossing => `${crossing.from} → ${crossing.specifier}`))
    }),
}

const ProofPaths = Schema.Struct({
  file: Schema.optionalKey(Schema.String),
  recording: Schema.optionalKey(Schema.String),
  desktop: Schema.optionalKey(Schema.String),
  phone: Schema.optionalKey(Schema.String),
})

const FeatureMap = Schema.fromJsonString(
  Schema.Struct({
    features: Schema.Array(Schema.Struct({ tags: Schema.optionalKey(Schema.Array(Schema.String)), proof: Schema.optionalKey(Schema.Array(ProofPaths)) })),
  }),
)

/** G11: the proof paths of one plugin's feature map that live outside it, but a `shell` row's `apps/*\/test` proofs. */
const foreignProofs = (options: { readonly plugin: string; readonly features: typeof FeatureMap.Type }): ReadonlyArray<string> =>
  options.features.features.flatMap(feature =>
    (feature.proof ?? [])
      .flatMap(proof => [proof.file, proof.recording, proof.desktop, proof.phone])
      .filter((path): path is string => path !== undefined && path !== '')
      .filter(path => !path.startsWith(`${options.plugin}/`) && !(feature.tags?.includes('shell') === true && /^apps\/[^/]+\/test\//u.test(path))),
  )

/** G11 */
const evidenceHome: Guard = {
  id: 'evidence-home',
  row: 'G11',
  rule: 'a plugin’s features.json proves it with files inside the plugin (apps/*/test only for a row tagged shell)',
  counted: true,
  scan: root =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const plugins = yield* Tree.directories({ root, directory: 'plugins' })
      const found = yield* Effect.forEach(plugins, plugin =>
        Effect.gen(function* () {
          const file = path.join(root, plugin, 'features.json')
          if (!(yield* fs.exists(file))) return []
          const features = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(FeatureMap)))

          return foreignProofs({ plugin, features }).map(() => plugin)
        }),
      )

      return tally(found.flat())
    }),
}

/** G14 */
const systemBoots: Guard = {
  id: 'system-boots',
  row: 'G14',
  rule: 'apps/web/test boots no more sessions, servers or browsers than frozen: a plugin proves itself on its own scene',
  counted: true,
  scan: root =>
    Effect.gen(function* () {
      const paths = yield* Tree.files({ root, directory: 'apps/web/test', keep: isSource })
      const files = yield* Tree.read({ root, paths })

      return tally(files.flatMap(file => [...file.text.matchAll(systemBoot)].map(() => file.path)))
    }),
}

/** G15 */
const fanIn: Guard = {
  id: 'fan-in',
  row: 'G15',
  rule: `no module grows its share of the unit test files that load it, and none crosses ${FanInGuard.hubShare * 100} % of them: split the hub or import a narrower module`,
  counted: true,
  scan: root =>
    Effect.map(FanInGraph.tree(root), graph => {
      const counts = FanInGraph.count(graph)
      return new Map([...counts.byModule].filter(([, count]) => count > Math.ceil(FanInGuard.hubShare * counts.tests)))
    }),
  judge: options => Effect.map(FanInGraph.tree(options.root), graph => FanInGuard.judge({ graph, frozen: options.frozen })),
}

const guards: ReadonlyArray<Guard> = [
  appsNoPlugin,
  appsNoPluginLiterals,
  packagesNoPlugin,
  noRawUi,
  noFrameSource,
  pluginShellDeps,
  runtimeBuiltins,
  pluginsWithoutBuiltin,
  exposureIds,
  appsDeps,
  commentBlocks,
  noCrossRoot,
  systemBoots,
  pluginContractImports,
  evidenceHome,
  fanIn,
]

const frozenFile = (options: { readonly root: string; readonly guard: Guard }) => `${options.root}/tooling/composition/test/${options.guard.id}.allow.json`

const regenerate = (guard: Guard) => `node tooling/composition/guards.ts --write ${guard.id}`

/** The guard's scan against its frozen list. */
const judge = Effect.fn('composition guard judge')(function* (options: { readonly root: string; readonly guard: Guard }) {
  if (options.guard.judge !== undefined) return yield* options.guard.judge({ root: options.root, frozen: yield* Frozen.read(frozenFile(options)) })
  const [scanned, frozen] = yield* Effect.all([options.guard.scan(options.root), Frozen.read(frozenFile(options))])
  // A list guard freezes keys: a key found twice (a type and a value import of one specifier) is one entry.
  const found: Offenders = options.guard.counted ? scanned : new Map([...scanned.keys()].map(key => [key, 1] as const))

  return { found, ...Frozen.verdict({ found, frozen, counted: options.guard.counted }) }
})

/** The composition guards, their pure scanners (for fixture tests) and the judge a test runs. */
export class CompositionGuards {
  static readonly all = guards
  static readonly byId = (id: string): Guard => {
    const guard = guards.find(candidate => candidate.id === id)
    if (guard === undefined) throw new Error(`no composition guard ${id}`)
    return guard
  }
  static readonly judge = judge
  static readonly regenerate = regenerate
  static readonly longCommentBlocks = longCommentBlocks
  static readonly crossRootImports = crossRootImports
  static readonly stringLiterals = stringLiterals
}

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const root = path.resolve(import.meta.dirname, '../..')
  const write = args.includes('--write')
  const named = args.filter(arg => !arg.startsWith('--'))
  const selected = Array.isReadonlyArrayEmpty(named) ? guards : named.map(CompositionGuards.byId)
  // The guards are independent scans of one tree, so they judge side by side: 27 s one at a time, about half that at
  // four, and the slowest scan (the import walk) is the floor. The verdicts print in row order, as they always did.
  const verdicts = yield* Effect.forEach(selected, guard => Effect.map(judge({ root, guard }), verdict => ({ guard, verdict })), { concurrency: 4 })
  for (const { guard, verdict } of verdicts) {
    if (write) {
      yield* Frozen.write({ file: frozenFile({ root, guard }), found: verdict.found, counted: guard.counted, regenerate: regenerate(guard) })
      yield* Console.log(
        `${guard.row} ${guard.id}: froze ${verdict.found.size} key(s), ${[...verdict.found.values()].reduce((sum, count) => sum + count, 0)} offence(s)`,
      )
      continue
    }
    yield* Console.log(`${guard.row} ${guard.id}: ${verdict.found.size} key(s), ${verdict.grown.length} grown, ${verdict.stale.length} stale`)
    for (const line of verdict.grown) yield* Console.log(`  new: ${line}`)
    for (const line of verdict.stale) yield* Console.log(`  fixed, shrink the list: ${line}`)
  }
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
