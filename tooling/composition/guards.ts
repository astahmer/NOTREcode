import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Console, Effect, FileSystem, Path, Schema, Stdio } from 'effect'
import { type Declared, PluginApart } from './apart.ts'
import { Frozen, type Offenders, type Reported } from './frozen.ts'
import type { PluginPackage } from './imports.ts'
import { Neighbours } from './neighbours.ts'
import { Tree } from './tree.ts'
import { CompositionWorkspace } from './workspace.ts'
import { PluginImports } from '../plugin-boundaries/imports.ts'
import { FanInGraph } from '../fan-in/graph.ts'
import { FanInGuard } from '../fan-in/guard.ts'
import {
  appLiterals,
  builtinIds,
  commentBlocks as commentBlockRule,
  CompositionScan,
  coreExposure,
  directPictures as directPictureRule,
  frameSources,
  operationIds,
  packageLiterals,
  pluginIds,
  systemBoots as systemBootRule,
} from '../tree-rules/rules/composition.ts'
import { imports } from '../tree-rules/rules/imports.ts'
import { pathClimbs } from '../tree-rules/rules/path-climbs.ts'
import { TreeRules, type TreeReading } from '../tree-rules/tree.ts'

/**
 * The composition guards (G1–G22, `README.md`): each one reads the tree, finds today's offenders of one
 * dependency rule and compares them with its frozen list `test/<id>.allow.json`, which may only shrink. A new offender
 * fails, and so does a frozen one that stopped offending: `node tooling/composition/guards.ts --write [id…]` rewrites the
 * lists from the tree.
 */
type Requirements = FileSystem.FileSystem | Path.Path

/** What a guard scans: the tree on disk, and the one reading of its sources every guard of a run shares. */
interface Scanned {
  readonly root: string
  /** Read when the first guard asks for it: the guards over manifests and file names never do. */
  readonly tree: Effect.Effect<TreeReading, unknown, Requirements>
}

export interface Guard {
  readonly id: string
  /** The plan's row, `G1`. */
  readonly row: string
  readonly rule: string
  /** A counted guard freezes a number per key; a list guard freezes the keys. */
  readonly counted: boolean
  readonly scan: (options: Scanned) => Effect.Effect<Offenders, unknown, Requirements>
  /**
   * A guard whose list is not judged key by key against the scan (G15 compares shares of a suite that grows) judges
   * itself; `found` is what `--write` freezes.
   */
  readonly judge?: (options: Scanned & { readonly frozen: Offenders }) => Effect.Effect<Verdict, unknown, Requirements>
}

type Verdict = Reported

const isSource = (path: string) => /\.tsx?$/u.test(path) && !path.endsWith('.d.ts')

const tally = (keys: ReadonlyArray<string>): Offenders => {
  const counts = new Map<string, number>()
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  return counts
}

/** A counted rule's facts are the offences per file. */
const countsOf = (options: Scanned, rule: typeof commentBlockRule): Effect.Effect<Offenders, unknown, Requirements> =>
  Effect.map(options.tree, tree => tree.factsOf(rule))

const pluginNamed = (specifier: string, plugins: ReadonlyArray<PluginPackage>): PluginPackage | undefined =>
  plugins.find(plugin => specifier === plugin.name || specifier.startsWith(`${plugin.name}/`))

/** The operation ids plugins define: what an app may only reach through a registry. */
const pluginOperationIds = (tree: TreeReading): ReadonlySet<string> => new Set([...tree.factsOf(operationIds).values()].flat())

/** The plugin operation ids among one file's string literals. */
const namedOperations = (options: { readonly values: ReadonlyArray<string>; readonly operations: ReadonlySet<string> }): ReadonlyArray<string> =>
  options.values.filter(value => options.operations.has(value))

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
 */
const crossRootImports = (options: { readonly path: string; readonly imports: ReadonlyArray<{ readonly specifier: string }> }): ReadonlyArray<string> => {
  const own = rootOf(options.path)
  return options.imports
    .map(entry => entry.specifier)
    .filter(specifier => {
      if (!specifier.startsWith('../')) return false
      const reached = rootOf(resolveRelative(options.path, specifier))
      return reached !== undefined && reached !== own
    })
}

/** G1 */
const appsNoPlugin: Guard = {
  id: 'apps-no-plugin',
  row: 'G1',
  rule: 'apps/*/src (not *.gen.ts) has no value import of a plugin package: reach it through the kernel or a contribution',
  counted: true,
  scan: ({ root, tree }) =>
    Effect.gen(function* () {
      const [reading, plugins] = yield* Effect.all([tree, CompositionWorkspace.packages(root)])

      return tally(
        reading
          .readBy(appLiterals)
          .flatMap(path =>
            (reading.factsOf(imports).get(path) ?? []).filter(entry => !entry.typeOnly && pluginNamed(entry.specifier, plugins) !== undefined).map(() => path),
          ),
      )
    }),
}

/** G2 */
const appsNoPluginLiterals: Guard = {
  id: 'apps-no-plugin-literals',
  row: 'G2',
  rule: 'apps/*/src writes no plugin package specifier or plugin operation id as a string: read it from the registry',
  counted: true,
  scan: ({ root, tree }) =>
    Effect.gen(function* () {
      const [reading, plugins] = yield* Effect.all([tree, CompositionWorkspace.packages(root)])
      const operations = pluginOperationIds(reading)

      return tally(
        [...reading.factsOf(appLiterals)].flatMap(([path, values]) =>
          values.filter(value => operations.has(value) || pluginNamed(value, plugins) !== undefined).map(() => path),
        ),
      )
    }),
}

/** G3 */
const packagesNoPlugin: Guard = {
  id: 'packages-no-plugin',
  row: 'G3',
  rule: 'packages/*/package.json depends on no plugin package: a library never needs a plugin',
  counted: false,
  scan: ({ root }) =>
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
  scan: ({ root }) =>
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
  scan: options => countsOf(options, frameSources),
}

/** G6. A plugin whose tests alone run the shell's real layout (a devDependency its own code never imports) is no offender. */
const pluginShellDeps: Guard = {
  id: 'plugin-shell-deps',
  row: 'G6',
  rule: 'no plugin package.json depends on @notrecode/docklayout or a shell app package (apps/*), but for its tests alone',
  counted: false,
  scan: ({ root, tree }) =>
    Effect.gen(function* () {
      const [reading, plugins, apps] = yield* Effect.all([tree, manifestsOf({ root, group: 'plugins' }), manifestsOf({ root, group: 'apps' })])
      const shell = new Set(['@notrecode/docklayout', ...apps.map(app => app.manifest.name)])

      const importedBySource = (options: { readonly directory: string; readonly name: string }) =>
        [...reading.factsOf(imports)].some(
          ([path, found]) =>
            path.startsWith(`${options.directory}/`) &&
            !path.startsWith(`${options.directory}/test/`) &&
            found.some(entry => entry.specifier === options.name || entry.specifier.startsWith(`${options.name}/`)),
        )

      return tally(
        plugins.flatMap(entry =>
          declaredDependencies(entry.manifest, allSections)
            .filter(name => shell.has(name))
            .filter(name => declaredDependencies(entry.manifest, runtimeSections).includes(name) || importedBySource({ directory: entry.directory, name }))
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
  scan: ({ root }) =>
    Effect.map(Tree.files({ root, directory: 'packages/runtime/src', keep: path => /^packages\/runtime\/src\/[^/]+-builtins?\.ts$/u.test(path) }), tally),
}

/** G7, second half */
const pluginsWithoutBuiltin: Guard = {
  id: 'plugins-without-builtin',
  row: 'G7',
  rule: 'every plugin has src/builtin.ts, exported as `./builtin`',
  counted: false,
  scan: ({ root }) =>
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
  scan: ({ tree }) =>
    Effect.map(tree, reading => {
      const operations = pluginOperationIds(reading)
      return tally([...reading.factsOf(coreExposure)].flatMap(([path, values]) => namedOperations({ values, operations }).map(() => path)))
    }),
}

/** G9 */
const appsDeps: Guard = {
  id: 'apps-deps',
  row: 'G9',
  rule: 'an app declares no more @notrecode/* dependencies than frozen: it composes plugins from a profile',
  counted: true,
  scan: ({ root }) =>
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
  scan: options => countsOf(options, commentBlockRule),
}

/** G12 */
const noCrossRoot: Guard = {
  id: 'no-cross-root',
  row: 'G12',
  rule: 'no relative import crosses from one of apps, packages, plugins, tooling into another: import the package by name',
  counted: false,
  scan: ({ tree }) =>
    Effect.map(tree, reading =>
      tally(
        [...reading.factsOf(imports)]
          .filter(([path]) => rootOf(path) !== undefined && isSource(path))
          .flatMap(([path, found]) => [...new Set(crossRootImports({ path, imports: found }))].map(specifier => `${path} → ${specifier}`)),
      ),
    ),
}

/** G4 */
const pluginContractImports: Guard = {
  id: 'plugin-contract-imports',
  row: 'G4',
  rule: 'a plugin imports another plugin only through contracts, settings, config, schemas or a subpath the target lists in notrecode.extends',
  counted: false,
  scan: ({ root, tree }) =>
    Effect.gen(function* () {
      const [reading, manifests] = yield* Effect.all([tree, manifestsOf({ root, group: 'plugins' })])
      // A test drives another plugin's real implementation on purpose: only the plugin's own code is judged.
      const files = [...reading.factsOf(imports)]
        .filter(([path]) => path.startsWith('plugins/') && isSource(path) && !path.split('/').includes('test'))
        .map(([path, found]) => ({ path, imports: found }))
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
  scan: ({ root }) =>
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
  scan: options => countsOf(options, systemBootRule),
}

const fanInGraph = (options: Scanned) => Effect.flatMap(options.tree, tree => FanInGraph.reading({ root: options.root, tree }))

/** G15 */
const fanIn: Guard = {
  id: 'fan-in',
  row: 'G15',
  rule: `no module grows its share of the unit test files that load it, and none crosses ${FanInGuard.hubShare * 100} % of them: split the hub or import a narrower module`,
  counted: true,
  scan: options =>
    Effect.map(fanInGraph(options), graph => {
      const counts = FanInGraph.count(graph)
      return new Map([...counts.byModule].filter(([, count]) => count > Math.ceil(FanInGuard.hubShare * counts.tests)))
    }),
  judge: options => Effect.map(fanInGraph(options), graph => FanInGuard.judge({ graph, frozen: options.frozen })),
}

/**
 * G16. A plugin that calls another plugin by id is the loose coupling the kernel offers, so plugins are not judged; a
 * library that does so knows a domain concept, and every surface over it needs that plugin.
 */
const packagesNoPluginOperations: Guard = {
  id: 'packages-no-plugin-operations',
  row: 'G16',
  rule: 'packages/*/src writes no more plugin operation ids than frozen: the caller passes the operation, or the plugin contributes it',
  counted: true,
  scan: ({ tree }) =>
    Effect.map(tree, reading => {
      const operations = pluginOperationIds(reading)
      return tally([...reading.factsOf(packageLiterals)].flatMap(([path, values]) => namedOperations({ values, operations }).map(() => path)))
    }),
}

/** G17 */
const directPictures: Guard = {
  id: 'direct-pictures',
  row: 'G17',
  rule: 'a test takes no more pictures of its own than frozen: `shootInto` and `paths.shoot` refuse one that names the machine it was taken on',
  counted: true,
  scan: options => countsOf(options, directPictureRule),
}

const neighbours = Effect.fn('composition neighbours read')(function* ({ root, tree }: Scanned) {
  const [reading, packages, plugins] = yield* Effect.all([tree, manifestsOf({ root, group: 'packages' }), manifestsOf({ root, group: 'plugins' })])

  return Neighbours.graph({
    modules: [...reading.factsOf(imports)].map(([path, found]) => ({ path, specifiers: found.map(entry => entry.specifier) })),
    packages: [...packages, ...plugins].map(entry => ({ directory: entry.directory, name: entry.manifest.name })),
  })
})

/** G18 */
const testLoops: Guard = {
  id: 'test-loops',
  row: 'G18',
  rule: 'no test imports a package whose own code needs the tested one: test the pair in the package that already depends on the other',
  counted: false,
  scan: options => Effect.map(neighbours(options), graph => tally(Neighbours.testLoops(graph))),
}

/** G19 */
const pluginDependencies: Guard = {
  id: 'plugin-dependencies',
  row: 'G19',
  rule: `a plugin's own code imports at most ${Neighbours.maxPluginDependencies} other plugins, and none past that grows: contribute to an operation, or call it by id`,
  counted: true,
  scan: options => Effect.map(neighbours(options), Neighbours.crowded),
}

/** The plugins a file names: in a list, only when every string of it is a plugin's id. */
const namedPlugins = (options: { readonly uses: ReadonlyArray<ReadonlyArray<string>>; readonly ids: ReadonlySet<string> }): ReadonlyArray<string> => [
  ...new Set(options.uses.filter(names => names.every(name => options.ids.has(name))).flat()),
]

/** The web shell's own name, which its preferences built-in (`plugins/web-preferences`) shares: naming itself is no coupling. */
const shellId = 'web'

/** G21 */
const hardCodedPlugins: Guard = {
  id: 'hard-coded-plugins',
  row: 'G21',
  rule: 'apps/*/src and packages/*/src name no plugin by id: read the registry, or let the plugin declare the fact in its built-in entry',
  counted: false,
  scan: ({ root, tree }) =>
    Effect.gen(function* () {
      const [reading, plugins] = yield* Effect.all([tree, CompositionWorkspace.packages(root)])
      const ids = new Set([...plugins.map(plugin => plugin.name.replace('@notrecode/', '')), ...[...reading.factsOf(builtinIds).values()].flat()])
      ids.delete(shellId)

      return tally([...reading.factsOf(pluginIds)].flatMap(([path, uses]) => namedPlugins({ uses, ids }).map(id => `${path} → ${id}`)))
    }),
}

const declaredBy = (manifest: PackageManifest): Declared => ({
  name: manifest.name,
  runtime: new Set(declaredDependencies(manifest, runtimeSections)),
  all: new Set(declaredDependencies(manifest, allSections)),
})

/** G22 */
const pluginDeclares: Guard = {
  id: 'plugin-declares',
  row: 'G22',
  rule: 'a plugin and its tests import only packages their own package.json declares: the repository root is not there in another repository',
  counted: false,
  scan: ({ root, tree }) =>
    Effect.gen(function* () {
      const [reading, plugins] = yield* Effect.all([tree, manifestsOf({ root, group: 'plugins' })])
      const tests = yield* Effect.forEach(plugins, plugin => manifestsOf({ root, group: plugin.directory }))
      const byDirectory = new Map([...plugins, ...tests.flat()].map(entry => [entry.directory, declaredBy(entry.manifest)]))

      return tally(
        [...reading.factsOf(imports)]
          .filter(([path]) => path.startsWith('plugins/') && isSource(path))
          .flatMap(([path, found]) => {
            const directory = path.split('/').slice(0, 2).join('/')
            const plugin = byDirectory.get(directory)
            if (plugin === undefined) return []
            const test = path.startsWith(`${directory}/test/`) ? byDirectory.get(`${directory}/test`) : undefined
            return PluginApart.undeclared({ path, imports: found, plugin, test }).map(name => `${path} → ${name}`)
          }),
      )
    }),
}

/** G20 */
const pluginStaysInside: Guard = {
  id: 'plugin-stays-inside',
  row: 'G20',
  rule: 'no plugin file or test reaches outside its plugin by path: import the package by name, or keep the file in the plugin',
  counted: false,
  scan: ({ root, tree }) =>
    Effect.gen(function* () {
      const [reading, plugins] = yield* Effect.all([tree, Tree.directories({ root, directory: 'plugins' })])
      const directories = new Set(plugins)

      return tally(
        [...reading.factsOf(pathClimbs)].flatMap(([path, climbs]) => PluginApart.outside({ path, climbs, directories }).map(target => `${path} → ${target}`)),
      )
    }),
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
  packagesNoPluginOperations,
  directPictures,
  testLoops,
  pluginDependencies,
  hardCodedPlugins,
  pluginDeclares,
  pluginStaysInside,
]

const frozenFile = (options: { readonly root: string; readonly guard: Guard }) => `${options.root}/tooling/composition/test/${options.guard.id}.allow.json`

const regenerate = (guard: Guard) => `node tooling/composition/guards.ts --write ${guard.id}`

/** The guard's scan against its frozen list. */
const judge = Effect.fn('composition guard judge')(function* (options: Scanned & { readonly guard: Guard }) {
  const frozen = yield* Frozen.read(frozenFile(options))
  if (options.guard.judge !== undefined) return yield* options.guard.judge({ root: options.root, tree: options.tree, frozen })
  const scanned = yield* options.guard.scan(options)
  // A list guard freezes keys: a key found twice (a type and a value import of one specifier) is one entry.
  const found: Offenders = options.guard.counted ? scanned : new Map([...scanned.keys()].map(key => [key, 1] as const))

  return { found, ...Frozen.compare({ found, frozen, counted: options.guard.counted }) }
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
  static readonly longCommentBlocks = CompositionScan.longCommentBlocks
  static readonly crossRootImports = crossRootImports
  static readonly namedOperations = namedOperations
  static readonly namedPlugins = namedPlugins
  static readonly stringLiterals = CompositionScan.stringLiterals
}

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const root = path.resolve(import.meta.dirname, '../..')
  const write = args.includes('--write')
  const named = args.filter(arg => !arg.startsWith('--'))
  const selected = Array.isReadonlyArrayEmpty(named) ? guards : named.map(CompositionGuards.byId)
  // One reading of the sources, shared by every guard that needs it; the verdicts print in row order.
  const tree = yield* Effect.cached(TreeRules.read(root))
  const verdicts = yield* Effect.forEach(selected, guard => Effect.map(judge({ root, tree, guard }), verdict => ({ guard, verdict })), { concurrency: 4 })
  for (const { guard, verdict } of verdicts) {
    if (write) {
      const frozen = yield* Frozen.read(frozenFile({ root, guard }))
      const written = yield* Frozen.write({ file: frozenFile({ root, guard }), frozen, verdict, counted: guard.counted, regenerate: regenerate(guard) })
      yield* Console.log(`${guard.row} ${guard.id}: froze ${written.size} key(s), ${[...written.values()].reduce((sum, count) => sum + count, 0)} offence(s)`)
      continue
    }
    yield* Console.log(`${guard.row} ${guard.id}: ${verdict.found.size} key(s), ${verdict.grown.length} grown, ${verdict.stale.length} stale`)
    for (const line of verdict.grown) yield* Console.log(`  new: ${line}`)
    for (const line of verdict.stale) yield* Console.log(`  fixed, shrink the list: ${line}`)
  }
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
