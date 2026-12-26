import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import type { pluginIslandFiles } from '@notrecode/runtime-contracts/generated-paths'
import { Effect, FileSystem, Path, Schema, Stdio } from 'effect'
import { readDistribution } from '../composition/distribution.ts'
import {
  askedOperationsFile,
  kitSourcesFile,
  lentMembersFile,
  pageRoutesFile,
  pluginIslandsFile,
  pluginWebApiFile,
  renderAskedOperations,
  renderKitSources,
  renderLentMembers,
  renderPageRoutes,
  renderPluginIslands,
  renderPluginWebApi,
  renderSideThreads,
  renderThemeDecorations,
  renderWebClients,
  sideThreadsFile,
  themeDecorationsFile,
  webClientsFile,
} from './generate.ts'

class IslandTableStale extends Schema.TaggedError<IslandTableStale>()('IslandTableStale', { message: Schema.String }) {}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const root = args.find(arg => arg !== '--check') ?? path.resolve(import.meta.dirname, '../..')
  const distribution = yield* readDistribution({ root }).pipe(
    Effect.catchTag('InvalidDistribution', error => Effect.fail(new IslandTableStale({ message: error.message }))),
  )
  const options = { root, distribution }
  // One row per declared file: `regen` hashes the same list, so a file written here and not listed there is a type error.
  const outputs = {
    [pluginIslandsFile]: yield* renderPluginIslands(options),
    [themeDecorationsFile]: yield* renderThemeDecorations(options),
    [kitSourcesFile]: yield* renderKitSources(options),
    [askedOperationsFile]: yield* renderAskedOperations(options),
    [sideThreadsFile]: yield* renderSideThreads(options),
    [pluginWebApiFile]: renderPluginWebApi(),
    [lentMembersFile]: renderLentMembers(),
    [pageRoutesFile]: yield* renderPageRoutes(options),
    [webClientsFile]: yield* renderWebClients(options),
  } satisfies Record<(typeof pluginIslandFiles)[number], string>
  const stale: Array<string> = []
  for (const [name, generated] of Object.entries(outputs)) {
    const file = path.join(root, name)
    if (!args.includes('--check')) yield* fs.writeFileString(file, generated)
    else if ((yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))) !== generated) stale.push(name)
  }
  if (stale.length > 0)
    return yield* new IslandTableStale({
      message: `${stale.join(' and ')} ${stale.length === 1 ? 'is' : 'are'} stale; run node --run regen -- --only plugin-islands.`,
    })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
