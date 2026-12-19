import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path, Schema } from 'effect'
import { PackageManifest, WorkspaceGraph } from '../workspace-cycles/cycles.ts'
import { DependencyPins } from './check.ts'

/** `node tooling/dependency-pins/main.ts` (part of `pnpm run lint`): fails on a dependency spec that is not one release. */
class UnpinnedDependencies extends Schema.TaggedError<UnpinnedDependencies>()('UnpinnedDependencies', { message: Schema.String, hint: Schema.String }) {}

const decodeRootManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(PackageManifest))

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(import.meta.dirname, '../..')
  const rootManifest = yield* Effect.flatMap(fs.readFileString(path.join(root, 'package.json')), decodeRootManifest)
  const packages = yield* WorkspaceGraph.load(root)
  const manifests = [{ manifest: rootManifest, directory: root }, ...packages.map(workspace => ({ manifest: workspace, directory: workspace.directory }))].map(
    entry => ({
      file: path.relative(root, path.join(entry.directory, 'package.json')),
      dependencies: entry.manifest.dependencies,
      devDependencies: entry.manifest.devDependencies,
      optionalDependencies: entry.manifest.optionalDependencies,
    }),
  )
  const found = DependencyPins.unpinned({ manifests, workspaceYaml: yield* fs.readFileString(path.join(root, 'pnpm-workspace.yaml')) })
  if (found.length === 0) return yield* Console.log(`Every dependency names one release across ${manifests.length} manifests and the catalog.`)
  for (const item of found) yield* Console.error(`unpinned: ${item.file} ${item.field} ${item.name}: ${item.spec}`)
  return yield* new UnpinnedDependencies({
    message: `${found.length} dependency spec(s) name a range instead of one release.`,
    hint: 'Write the exact release (`1.2.3`, no `^`, `~`, `latest` or `*`); a version two manifests share goes in the `catalog:` of pnpm-workspace.yaml and the manifests write `catalog:`.',
  })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
