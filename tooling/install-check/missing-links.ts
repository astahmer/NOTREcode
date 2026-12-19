import { Effect, FileSystem, Path, Schema } from 'effect'
import { WorkspaceGraph } from '../workspace-cycles/cycles.ts'

/**
 * A dependency a workspace package lists that its `node_modules` does not link: the install predates a lockfile or
 * package.json change (a rebase, a `jj new`). Imports of it fail, so a boot silently drops the plugin that needs it
 * and a generator reports the symptom (2026-12-19: regen failed with BuiltinOperationsMissing for plugins/disk).
 */
class StaleInstall extends Schema.TaggedError<StaleInstall>()('StaleInstall', {
  missing: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

const linkedFields = ['dependencies', 'devDependencies'] as const

/** `<package dir> → <dependency>` for every listed dependency with no link under that package's node_modules. */
export const missingLinks = Effect.fn('install links check')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const packages = yield* WorkspaceGraph.load(root)
  const directories = new Set<string>()
  const wanted = packages
    .filter(workspacePackage => !directories.has(workspacePackage.directory) && directories.add(workspacePackage.directory))
    .flatMap(workspacePackage =>
      linkedFields.flatMap(field => Object.keys(workspacePackage[field] ?? {}).map(dependency => ({ directory: workspacePackage.directory, dependency }))),
    )
  const missing = yield* Effect.filter(
    wanted,
    entry => fs.exists(path.join(entry.directory, 'node_modules', entry.dependency)).pipe(Effect.map(linked => !linked)),
    {
      concurrency: 32,
    },
  )

  return missing.map(entry => `${path.relative(root, entry.directory) || '.'} → ${entry.dependency}`)
})

/** Fails with the missing links and the one command that fixes them, before a tool reports their symptom instead. */
export const requireInstalled = Effect.fn('install require')(function* (root: string) {
  const missing = yield* missingLinks(root)
  if (missing.length === 0) return
  return yield* new StaleInstall({
    missing,
    message: `the install is older than the manifests: ${missing.length} listed dependenc${missing.length === 1 ? 'y is' : 'ies are'} not linked (${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ', …' : ''}).`,
    hint: 'Run pnpm install --offline, then run this command again.',
  })
})
