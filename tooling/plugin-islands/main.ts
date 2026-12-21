import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path, Schema, Stdio } from 'effect'
import { readDistribution } from '../composition/distribution.ts'
import {
  kitSourcesFile,
  lentMembersFile,
  pageRoutesFile,
  pluginIslandsFile,
  pluginWebApiFile,
  renderKitSources,
  renderLentMembers,
  renderPageRoutes,
  renderPluginIslands,
  renderPluginWebApi,
  renderThemeDecorations,
  renderWebClients,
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
  const outputs = [
    [path.join(root, pluginIslandsFile), yield* renderPluginIslands(options)],
    [path.join(root, themeDecorationsFile), yield* renderThemeDecorations(options)],
    [path.join(root, kitSourcesFile), yield* renderKitSources(options)],
    [path.join(root, pluginWebApiFile), renderPluginWebApi()],
    [path.join(root, lentMembersFile), renderLentMembers()],
    [path.join(root, pageRoutesFile), yield* renderPageRoutes(options)],
    [path.join(root, webClientsFile), yield* renderWebClients(options)],
  ] as const
  for (const [file, generated] of outputs) {
    if (!args.includes('--check')) yield* fs.writeFileString(file, generated)
    else if ((yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))) !== generated)
      return yield* new IslandTableStale({ message: 'Island table stale; run node --run regen -- --only plugin-islands.' })
  }
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
