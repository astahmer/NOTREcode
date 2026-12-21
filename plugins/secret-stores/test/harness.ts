import * as NodeServices from '@effect/platform-node/NodeServices'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'

/** A fresh installation home and project directory; `variables` are the only environment the runtime sees. */
export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-secret-stores-' })
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(project, { recursive: true })

  const writeJson = (file: string, value: Schema.Json) =>
    Effect.andThen(fs.makeDirectory(path.dirname(file), { recursive: true }), fs.writeFileString(file, JSON.stringify(value)))
  return {
    home,
    project,
    installationFile: path.join(home, 'config.json'),
    projectFile: path.join(project, '.notrecode', 'config.json'),
    writeJson,
    writeText: (file: string, text: string) => Effect.andThen(fs.makeDirectory(path.dirname(file), { recursive: true }), fs.writeFileString(file, text)),
  }
})

export const environment = (variables: Record<string, string>) =>
  Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: variables })))

export const platform = NodeServices.layer
