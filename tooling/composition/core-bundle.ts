import { Effect, Schema } from 'effect'
import { build, type OutputChunk, type Plugin } from 'rolldown'
import { cliMinify } from '../../apps/cli/build-options.ts'
import { bundleExternals } from '../build-externals.ts'
import { distributionEntriesPlugin, packagesPattern, readDistributionEntries } from './distribution-entries.ts'
import { PluginIndexBuild } from './plugin-index-build.ts'
import { CompositionWorkspace } from './workspace.ts'

/**
 * The CLI bundle as `apps/cli/build.ts` makes it, with every plugin package outside `keep` left external: the
 * "core-only" distribution of plans/work/cli-core-split.md (C0b measures it, C1 boots it). An external package is not in
 * the output, so from a directory with no `node_modules` it is exactly a plugin that is not installed: an import of it
 * fails when, and only when, it is reached.
 */

class CoreBundleFailed extends Schema.TaggedError<CoreBundleFailed>()('CoreBundleFailed', { message: Schema.String }) {}

interface CoreBundle {
  /** The plugin packages left out, by `package.json` name. */
  readonly outside: ReadonlyArray<string>
  readonly chunks: ReadonlyArray<OutputChunk>
  readonly bytes: number
  /** Outside packages a kept chunk imports statically: a module that names one fails as soon as it loads. */
  readonly staticOutside: ReadonlyArray<string>
  /** Outside packages only reached through `import()`: a loader row, failing only when that row runs. */
  readonly dynamicOutside: ReadonlyArray<string>
}

const packageNameOf = (specifier: string) => specifier.split('/').slice(0, 2).join('/')

export const buildCoreBundle = Effect.fn('composition core-bundle build')(function* (options: {
  readonly root: string
  readonly outDir: string
  /** Plugin packages that stay in; `undefined` keeps every one (today's full set). */
  readonly keep: ReadonlySet<string> | undefined
  /**
   * Keep the outside packages' contract and registry subpaths (their Schemas, settings and built-in rows): the core
   * carries the command metadata of what it does not ship (S1), so only their runtime code is left out. Default false:
   * everything outside is left out, the floor C0b measures.
   */
  readonly contracts?: boolean
  /** The web UI and plugin `ui/` maps, when the caller embeds them. */
  readonly plugins?: ReadonlyArray<Plugin>
}) {
  const keep = options.keep
  const plugins = yield* CompositionWorkspace.packages(options.root).pipe(Effect.mapError(() => new CoreBundleFailed({ message: 'cannot read plugins/' })))
  /**
   * The built-in entries the kept packages carry, embedded the way `apps/cli/build.ts` and the TUI's bundle embed them: the
   * runtime boots its entries from that table (`distribution-bundle.ts`), and a bundle without it indexes a checkout that
   * is not beside it, so it boots no plugin at all. An outside package's entry stays out: the core ships only its set.
   */
  const entries = (yield* readDistributionEntries()).filter(file => keep === undefined || keep.has(file.package))
  const outside = keep === undefined ? [] : plugins.map(plugin => plugin.name).filter(name => !keep.has(name))
  const pattern = outside.length === 0 ? undefined : packagesPattern({ names: outside, contracts: options.contracts === true })
  const output = yield* Effect.tryPromise({
    try: () =>
      build({
        input: `${options.root}/apps/cli/src/main.ts`,
        platform: 'node',
        transform: {
          define: { 'globalThis.NOTRE_BUILD_ID': '"core-bundle"', 'globalThis.NOTRE_SOURCE_COMMIT': 'undefined', 'globalThis.NOTRE_SOURCE_TIME': 'undefined' },
        },
        external: [...bundleExternals, ...(pattern === undefined ? [] : [pattern])],
        plugins: [PluginIndexBuild.resolutions().plugin, distributionEntriesPlugin(entries), ...(options.plugins ?? [])],
        logLevel: 'silent',
        output: {
          dir: options.outDir,
          entryFileNames: 'notre.mjs',
          format: 'esm',
          minify: cliMinify,
          codeSplitting: true,
          chunkFileNames: 'chunks/[name]-[hash].mjs',
        },
      }),
    catch: error => new CoreBundleFailed({ message: `rolldown could not bundle the CLI: ${String(error)}` }),
  })

  const chunks = output.output.flatMap(file => (file.type === 'chunk' ? [file] : []))
  const named = (specifiers: ReadonlyArray<string>) =>
    pattern === undefined ? [] : [...new Set(specifiers.filter(specifier => pattern.test(specifier)).map(packageNameOf))].sort()
  const staticOutside = named(chunks.flatMap(chunk => chunk.imports))
  return {
    outside,
    chunks,
    bytes: chunks.reduce((sum, chunk) => sum + new TextEncoder().encode(chunk.code).byteLength, 0),
    staticOutside,
    dynamicOutside: named(chunks.flatMap(chunk => chunk.dynamicImports)).filter(name => !staticOutside.includes(name)),
  } satisfies CoreBundle
})
