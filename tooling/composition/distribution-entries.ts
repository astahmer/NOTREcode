import { distributedBuiltinIds, distributionEntryFiles } from '../../packages/runtime/src/distribution-entries.ts'
import { Effect, Schema } from 'effect'
import type { Plugin } from 'rolldown'
import { readDistribution } from './distribution.ts'
import { CompositionImports } from './imports.ts'
import { CompositionWorkspace } from './workspace.ts'

/** One plugin package the bundle ships with a built-in entry, and the file its `./builtin` resolves to. */
export interface DistributionEntryFile {
  readonly package: string
  readonly entryPath: string
}

/**
 * The default profile's plugin index as a build reads it: every package the distribution ships with a `./builtin`
 * entry, resolved through the same index a source run boots from (`packages/runtime/src/distribution-entries.ts`).
 */
export const readDistributionEntries = Effect.fn('build distribution entries')(function* () {
  return yield* distributionEntryFiles({ home: undefined, ids: distributedBuiltinIds })
})

/**
 * The one module a bundle replaces: `distribution-bundle.ts` exports the placeholder `null`, and this `load` hook answers
 * it with each package's `import()` of its entry file, which the bundler turns into that entry's chunk. A bundle cannot
 * follow the `import(path)` a source run makes, so this map is how a release finds its built-in entries — `apps/cli`'s
 * bundle (`apps/cli/build.ts`) and the TUI's (`apps/tui/bench/bundle.ts`) both apply it, so neither ships a runtime that
 * boots only its own entries and looks for a checkout's `plugins/` beside a binary.
 */
export const distributionEntriesPlugin = (files: ReadonlyArray<DistributionEntryFile>): Plugin => ({
  name: 'notre-distribution-entries',
  load(id) {
    if (!id.replaceAll('\\', '/').endsWith('/packages/runtime/src/distribution-bundle.ts')) return null
    const rows = files.map(file => `  { package: ${JSON.stringify(file.package)}, load: () => import(${JSON.stringify(file.entryPath)}) },`)
    return `export const bundledDistribution = [\n${rows.join('\n')}\n]\n`
  },
})

/**
 * `@notrecode/a|@notrecode/b` and every subpath of either, or with `contracts` only their runtime code: the root entry and every
 * subpath that is not a contract or registry one (`CompositionImports.contractSubpaths`). Names are `@notrecode/[a-z0-9-]+`:
 * nothing in them needs escaping.
 */
export const packagesPattern = (options: { readonly names: ReadonlyArray<string>; readonly contracts: boolean }) => {
  const kept = options.contracts ? `(?!(?:${[...CompositionImports.contractSubpaths].join('|')})$)` : ''
  return new RegExp(`^(?:${options.names.join('|')})(?:/${kept}.*)?$`, 'u')
}

class SlimDistributionRefused extends Schema.TaggedError<SlimDistributionRefused>()('SlimDistributionRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * A slim build of one surface (`apps/cli/build.ts --profile <surface>`, composition A23): the plugin packages its profile
 * document names, and the bundler `external` that leaves out the runtime code of every other plugin package. Their
 * contract and registry subpaths stay in, so the CLI still describes a command it does not ship and names what it lacks.
 */
export const slimDistribution = Effect.fn('build slim distribution')(function* (options: { readonly root: string; readonly name: string }) {
  const distribution = yield* readDistribution({ root: options.root }).pipe(
    Effect.mapError(error => new SlimDistributionRefused({ message: error.message, hint: 'Fix packages/runtime/distribution.json, then rebuild.' })),
  )
  const packages = [...distribution.surfaces].find(([name]) => name === options.name)?.[1] ?? []
  if (packages.length === 0)
    return yield* new SlimDistributionRefused({
      message: `--profile ${options.name || '(missing)'} names no surface with plugin packages`,
      hint: `Pass one of: ${[...distribution.surfaces.keys()].join(', ')} (packages/runtime/distribution.json \`profiles\`).`,
    })
  const keep = new Set(packages)
  const plugins = yield* CompositionWorkspace.packages(options.root).pipe(
    Effect.mapError(
      () => new SlimDistributionRefused({ message: 'could not read the plugin packages under plugins/', hint: 'Run the build from a checkout.' }),
    ),
  )
  const outside = plugins.map(plugin => plugin.name).filter(name => !keep.has(name))

  return { keep, external: outside.length === 0 ? undefined : packagesPattern({ names: outside, contracts: true }) }
})
