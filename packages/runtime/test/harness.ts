import * as NodeServices from '@effect/platform-node/NodeServices'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { invoke } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { activity, runKind } from '@notrecode/runs'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'

/** A fresh installation home and project directory; `variables` are the only environment the runtime sees. */
export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-runtime-' })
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

const Text = Schema.Struct({ text: Schema.String })

export const fixtureStep = defineOperation({
  id: 'fixture.step',
  kind: 'mutation',
  description: 'Upper-cases a text; a test can hold it open. Runs only when the user asked.',
  input: Text,
  output: Text,
})

/**
 * Run kind `fixture.shout`: one journaled `fixture.step` per word. `hold` runs before the step for the word `hold`, so a
 * test can stop a run mid-flight; `executed` sees every step that really ran (not replayed); `capture` sees the
 * invocation each step ran under (provenance of the recovering process, for example).
 */
export const shoutPlugin = (options: {
  readonly hold: Effect.Effect<void>
  readonly executed: (word: string) => Effect.Effect<void>
  readonly capture?: (invocation: Invocation, word: string) => Effect.Effect<void>
}) =>
  definePlugin({
    id: 'fixture-shout',
    version: '1.0.0',
    operations: [fixtureStep],
    setup: Effect.succeed([
      contribute(fixtureStep).impl({
        name: 'upper',
        run: input =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            if (input.text === 'hold') yield* options.hold
            yield* options.executed(input.text)
            if (options.capture !== undefined) yield* options.capture(invocation, input.text)

            return { text: input.text.toUpperCase() }
          }),
      }),
      ...runKind({
        kind: 'fixture.shout',
        description: 'Upper-cases words, one activity each.',
        input: Schema.Struct({ words: Schema.Array(Schema.String) }),
        output: Schema.Struct({ shouted: Schema.Array(Schema.String) }),
        run: input =>
          Effect.map(
            Effect.forEach(input.words, word => activity(`word:${word}`, invoke(fixtureStep, { text: word }), { output: Text })),
            results => ({ shouted: results.map(result => result.text) }),
          ),
      }),
    ]),
  })
