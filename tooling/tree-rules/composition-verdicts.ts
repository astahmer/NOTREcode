import { Effect, FileSystem, Path, Schema } from 'effect'
import { bundleExternals } from '../build-externals.ts'
import { classifyDependencies, CliDependencies } from '../composition/dependencies.ts'
import { readDistribution } from '../composition/distribution.ts'
import { GodPlugins } from '../composition/god-plugins.ts'
import { CompositionImports, type ScannedFile } from '../composition/imports.ts'
import { CompositionWorkspace } from '../composition/workspace.ts'
import { godPlugins } from './rules/god-plugins.ts'
import { imports } from './rules/imports.ts'
import type { TreeReading } from './tree.ts'
import type { Finding, TreeVerdict } from './verdict.ts'

/** A package manifest as these verdicts read it: the two sections a direct dependency can sit in. */
const DirectDependencies = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
)

const manifestOf = Effect.fn('manifest of')(function* (root: string, directory: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return yield* Schema.decodeUnknownEffect(DirectDependencies)(yield* fs.readFileString(path.join(root, directory, 'package.json')))
})

const reviewed = 'tooling/composition/allow.json'
const cliSources = 'apps/cli/src'
const cliManifest = 'apps/cli/package.json'
const runtimeSources = 'packages/runtime/src'
const isGenerated = (file: ScannedFile) => file.path.endsWith('.gen.ts')

/** The modules under one directory that import anything, from the pass's own reading. */
const importersIn = (tree: TreeReading, directory: string): ReadonlyArray<ScannedFile> =>
  [...tree.factsOf(imports)].filter(([path]) => path.startsWith(`${directory}/`) && path.endsWith('.ts')).map(([path, found]) => ({ path, imports: found }))

/** A scan that reached too little would pass whatever the sources import, so it is a red of its own. */
const tooFew = (what: string, options: { readonly file: string; readonly count: number; readonly least: number }): ReadonlyArray<Finding> =>
  options.count > options.least ? [] : [{ file: options.file, message: `the scan covered ${options.count} ${what}, expected more than ${options.least}` }]

const crossings: TreeVerdict = {
  id: 'cli-plugin-imports',
  title: 'the CLI imports no plugin runtime code its allow list does not review',
  judge: Effect.fn('cli plugin imports judge')(function* ({ root, tree }) {
    const files = importersIn(tree, cliSources)
    const [context, allow] = yield* Effect.all([CompositionWorkspace.context(root), CompositionWorkspace.allowlist(root)])
    const found = CompositionImports.cross({ files, context })

    return [
      ...tooFew('plugin packages', { file: 'tooling/composition/workspace.ts', count: context.plugins.length, least: 40 }),
      ...tooFew('CLI sources', { file: 'tooling/composition/workspace.ts', count: files.length, least: 100 }),
      ...tooFew('imports of plugin code from the CLI', { file: 'tooling/composition/imports.ts', count: found.length, least: 40 }),
      ...found
        .filter(crossing => !CompositionImports.allowed(crossing, allow.imports))
        .map(crossing => ({
          file: crossing.from,
          message: `${CompositionImports.describe(crossing)}: move plugin code behind the distribution, or review the import in ${reviewed} with its reason`,
        })),
      // An entry that matches nothing is a decision nobody revisited: the reviewed import moved or went away.
      ...allow.imports
        .filter(entry => !found.some(crossing => CompositionImports.allowed(crossing, [entry])))
        .map(entry => ({ file: reviewed, message: `no import matches ${entry.file} ${entry.specifier ?? '(every specifier)'} any more: drop the entry` })),
    ]
  }),
}

const presentation: ReadonlySet<string> = new Set(['kebab', 'cli-naming', 'render', 'schema-fields'].map(helper => `@notrecode/mcp/${helper}`))

const helpers: TreeVerdict = {
  id: 'cli-presentation',
  title: 'the CLI kebabs, names, renders and reads fields through the core, never through a plugin',
  judge: ({ tree }) =>
    Effect.sync(() =>
      importersIn(tree, cliSources)
        // `notre mcp serve` is the plugin's own surface, and a generated table names plugin commands by design.
        .filter(file => file.path !== 'apps/cli/src/commands/mcp.ts' && !isGenerated(file))
        .flatMap(file => CompositionImports.of(file))
        .filter(entry => presentation.has(entry.specifier))
        .map(entry => ({
          file: entry.from,
          message: `${entry.from}:${entry.line} ${entry.specifier}: import it from @notrecode/runtime-contracts/<helper> (cli-naming is exposure-presentation), it is CLI presentation, not a plugin’s runtime code`,
        })),
    ),
}

const core: TreeVerdict = {
  id: 'cli-core-plugins',
  title: 'the CLI reaches a plugin through a generated table, or from a package the distribution calls core',
  judge: Effect.fn('cli core plugins judge')(function* ({ root, tree }) {
    const [context, distribution] = yield* Effect.all([CompositionWorkspace.context(root), readDistribution({ root })])
    // A `*.gen.ts` table is the one place a plugin module may be named: a build writes it from the distribution, so a
    // release with another plugin set has another table and this client is unchanged. Every other file that reaches a
    // plugin's runtime code names a package the distribution must call core: the plugins a boot cannot defer.
    const files = importersIn(tree, cliSources).filter(file => !isGenerated(file))

    return CompositionImports.cross({ files, context })
      .filter(crossing => !distribution.core.includes(crossing.packageName))
      .map(crossing => ({
        file: crossing.from,
        message: `${CompositionImports.describe(crossing)}, a package the distribution does not call core: move the command to the owning plugin (its \`notrecode.cli\` rows and a \`./cli/*\` module) so a generated table loads it, or add it to packages/runtime/profiles/core.json with why the core itself must name it`,
      }))
  }),
}

const install: TreeVerdict = {
  id: 'cli-install',
  title: 'the client installs the core plus what its generated tables name, and no plugin those tables dropped',
  judge: Effect.fn('cli install judge')(function* ({ root, tree }) {
    const [context, distribution, manifest] = yield* Effect.all([CompositionWorkspace.context(root), readDistribution({ root }), manifestOf(root, 'apps/cli')])
    const expected = CliDependencies.expected({ core: distribution.core, tables: importersIn(tree, cliSources).filter(isGenerated) })
    const declared = CliDependencies.declared({ manifest, plugins: new Set(context.plugins.map(plugin => plugin.name)), expected })

    return [
      ...tooFew('plugin packages the client declares', { file: cliManifest, count: declared.length, least: 10 }),
      // The install follows the distribution: the client never installs a plugin nothing loads, and never loads one it
      // does not install.
      ...CliDependencies.gap({ declared, expected }).map(line => ({
        file: cliManifest,
        message: `${line}: declare what \`apps/cli/src/*.gen.ts\` and the distribution’s core name, and drop every other plugin`,
      })),
    ]
  }),
}

const statics: TreeVerdict = {
  id: 'runtime-static-plugins',
  title: 'the core keeps only the plugin imports its own layer composition needs, and reviews each of them',
  judge: Effect.fn('runtime static plugins judge')(function* ({ root, tree }) {
    const [context, allow] = yield* Effect.all([CompositionWorkspace.context(root), CompositionWorkspace.allowlist(root)])
    // A static import is a module edge the importer evaluates: only the boot's own Layer composition may keep one.
    const found = importersIn(tree, runtimeSources)
      .flatMap(file => CompositionImports.classified({ file, context }))
      .filter(entry => entry.kind === 'runtime' && !entry.dynamic)
    const reviews = allow.runtimeStatic.map(entry => `${entry.file} ${entry.specifier}`)
    const written = found.map(entry => `${entry.from} ${entry.specifier}`)

    return [
      ...found
        .filter((entry, index) => !reviews.includes(`${entry.from} ${entry.specifier}`) || written.indexOf(`${entry.from} ${entry.specifier}`) !== index)
        .map(entry => ({
          file: entry.from,
          message: `${entry.from}:${entry.line} imports ${entry.specifier} statically: defer it with loadPlugin(...), move the module to a contract subpath, or review it once in ${reviewed} with its reason`,
        })),
      ...reviews
        .filter((review, index) => !written.includes(review) || reviews.indexOf(review) !== index)
        .map(review => ({ file: reviewed, message: `no static import matches ${review} any more, or it is listed twice: drop the entry` })),
      ...(found.length < 20
        ? []
        : [
            {
              file: reviewed,
              message: `the core imports ${found.length} plugin modules statically, 19 at most: a boot that imports every plugin is the problem, not a reviewed exception`,
            },
          ]),
    ]
  }),
}

const loaders: TreeVerdict = {
  id: 'runtime-loader-table',
  title: 'the core names a plugin package through the generated loader table, never with its own specifier',
  judge: Effect.fn('runtime loader table judge')(function* ({ root, tree }) {
    const context = yield* CompositionWorkspace.context(root)
    const plugins = new Set(context.plugins.map(plugin => plugin.name))

    // A package root a source writes itself is a loader row nobody generated: the table is the only place for it.
    return importersIn(tree, runtimeSources)
      .filter(file => !file.path.endsWith('plugin-loaders.gen.ts'))
      .flatMap(file => CompositionImports.of(file))
      .filter(entry => entry.dynamic && entry.subpath === '' && plugins.has(entry.specifier))
      .map(entry => ({
        file: entry.from,
        message: `${entry.from}:${entry.line} ${entry.specifier}: load it with loadPlugin(...) from packages/runtime/src/plugin-loaders.gen.ts`,
      }))
  }),
}

const dependencies: TreeVerdict = {
  id: 'direct-dependencies',
  title: 'a direct dependency is what the package’s own imports say it is, never what its manifest section claims',
  judge: Effect.fn('direct dependencies judge')(function* ({ root, tree }) {
    // The two manifests a thin CLI is argued on: the client, and the core that assembles the built-ins.
    const judged = yield* Effect.forEach(['apps/cli', 'packages/runtime'], directory =>
      Effect.map(manifestOf(root, directory), manifest => {
        const file = `${directory}/package.json`
        const files = importersIn(tree, directory)
        const inSrc = (source: ScannedFile) => source.path.startsWith(`${directory}/src/`)
        const src = files.filter(inSrc)
        const other = files.filter(source => !inSrc(source))
        const classes = classifyDependencies({ manifest, src, other, externals: bundleExternals })

        return [
          ...tooFew(`sources of ${directory}/src`, { file, count: src.length, least: 60 }),
          ...tooFew(`packages ${directory} loads at runtime`, { file, count: classes.filter(entry => entry.verdict === 'runtime').length, least: 25 }),
          // A package nothing names is what the loader table and the distribution own, not a direct declaration: it
          // would ship, install and be reported as a dependency while no line of the package reaches it.
          ...classes
            .filter(entry => entry.verdict === 'unused')
            .map(entry => ({
              file,
              message: `${entry.name} is in ${entry.section}, and no import names it: drop it, or import it where it belongs (a command surface loads through the generated table)`,
            })),
          // The section is the other half: `src/` loading a package needs it at runtime, so a dev dependency there is a
          // release that fails to resolve, and a type-only or test-only package in `dependencies` is one an install pays for.
          ...classes
            .filter(entry => (entry.verdict === 'runtime' || entry.verdict === 'built-in registry') !== (entry.section === 'dependencies'))
            .map(entry => ({
              file,
              message: `${entry.name} is in ${entry.section}, but it is ${entry.verdict}: what \`src/\` loads belongs in dependencies, what it only erases or only the tests name in devDependencies`,
            })),
        ]
      }),
    )

    return judged.flat()
  }),
}

const ranking = 'tooling/composition/README.md'
const audited = 'tooling/composition/god-plugins.allow.json'

/** The ranking of this repository and the rows the audit wrote for it; `god-plugins.ts` prints the same judgement. */
const ranked: TreeVerdict = {
  id: 'god-plugins',
  title: 'every plugin past a size threshold has a reviewed row, and the README ranks the same plugins',
  judge: Effect.fn('god plugins judge')(function* ({ root, tree }) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const facts = [...tree.factsOf(godPlugins)]
    const weights = (yield* GodPlugins.directories(root)).map(name =>
      GodPlugins.sum(
        `plugins/${name}`,
        facts.filter(([file]) => file.startsWith(`plugins/${name}/`)).map(([, weight]) => weight),
      ),
    )
    const judgement = GodPlugins.judge({ weights, allow: yield* GodPlugins.allowlist(root) })
    const measured = GodPlugins.rowsOf(GodPlugins.table(judgement.ranked))
    const documented = GodPlugins.rowsOf(yield* fs.readFileString(path.join(root, ranking)))
    const regenerate = 'regenerate the table with `node tooling/composition/god-plugins.ts --markdown`'

    return [
      ...tooFew('ranked plugins', { file: 'tooling/composition/god-plugins.ts', count: measured.length, least: 30 }),
      ...judgement.unlisted.map(weight => ({
        file: audited,
        message: `${GodPlugins.describe(weight)} is past a threshold with no reviewed row: add its concerns and a verdict here, and its row to ${ranking}`,
      })),
      ...judgement.stale.map(row => ({
        file: audited,
        message: `${row.plugin} is under both thresholds: drop its row here and its line from ${ranking}`,
      })),
      ...measured.filter(row => !documented.includes(row)).map(row => ({ file: ranking, message: `the ranking lacks "${row}": ${regenerate}` })),
      ...documented
        .filter((row, index) => !measured.includes(row) || documented.indexOf(row) !== index)
        .map(row => ({ file: ranking, message: `the ranking says "${row}", which the sources do not or which it lists twice: ${regenerate}` })),
    ]
  }),
}

/** What the client and the core may import of a plugin, and what their manifests declare for it. */
export const compositionVerdicts: ReadonlyArray<TreeVerdict> = [crossings, helpers, core, install, statics, loaders, dependencies, ranked]
