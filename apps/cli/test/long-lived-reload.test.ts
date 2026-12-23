import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import type { GenerationInfo } from '@notrecode/kernel/kernel-service'
import { registerPluginApiModules } from '@notrecode/runtime/plugin-api-registry'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Stdio, Stream, Terminal } from 'effect'
import { longLived } from '../src/long-lived.ts'
import { stdioOutput } from '../src/output.ts'
import { withCliRuntime } from '../src/runtime.ts'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * An in-process surface that stays open (`notre repl`, `notre tui`) watches like `notre serve` does: a plugin file dropped in
 * a source directory, or a `config.json` written by another shell, reaches the running kernel as a new generation. The
 * long-lived profile is `{ pluginLoad: 'config' }`; the in-process boot used to load once, so both waits below timed out.
 */

/**
 * `start.ts` registers these before any command runs, and this test boots the runtime without it. Unregistered, the
 * dropped file's `@notrecode/kernel` import resolves only where Vitest's module cache answers it, so the file was green
 * everywhere except main's full run, which turns that cache off.
 */
registerPluginApiModules(() => import('@notrecode/runtime/plugin-api-modules').then(modules => modules.pluginApiModules))

/** A plugin file as a person drops one into the installation's plugin directory: the public API, nothing else. */
const droppedPlugin = `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'

const say = defineOperation({ id: 'greet.say', kind: 'query', description: 'Says hello.', input: Schema.Struct({}), output: Schema.String })

export default definePlugin({
  id: 'greet',
  version: '1.0.0',
  operations: [say],
  setup: Effect.succeed([contribute(say).impl({ name: 'greet', run: () => Effect.succeed('hello') })]),
})
`

/** What `start.ts` provides a command, over a scratch home and project. */
const environment = (dirs: { readonly home: string; readonly project: string }) =>
  Layer.mergeAll(
    NodeServices.layer,
    ConfigProvider.layer(
      ConfigProvider.fromEnv({ env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SHARED_SERVER: 'off' } }),
    ),
    stdioOutput.pipe(Layer.provideMerge(Stdio.layerTest({ stdin: Stream.empty }))),
    Layer.succeed(
      Terminal.Terminal,
      Terminal.make({
        columns: Effect.succeed(80),
        rows: Effect.succeed(24),
        size: Effect.die('not a terminal'),
        readInput: Effect.die('not a terminal'),
        readLine: Effect.die('not a terminal'),
        display: () => Effect.void,
      }),
    ),
  )

describe('an in-process surface that stays open', () => {
  it.live(
    'applies a dropped plugin file and a config.json edit written from outside, without a restart',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const plugins = path.join(dirs.home, 'plugins')
        const configFile = path.join(dirs.home, 'config.json')
        yield* fs.makeDirectory(plugins, { recursive: true })
        yield* fs.writeFileString(configFile, JSON.stringify({}))

        yield* withCliRuntime(
          ({ kernel }) =>
            Effect.gen(function* () {
              /**
               * Repeats an edit until the generation it deserves arrives. `fs.watch` can drop the one event a single write
               * makes on a loaded machine, and a rewrite is what the plugin host and the config store both react to, so
               * each attempt writes again instead of waiting longer on an event that never lands.
               */
              const untilGeneration = <E>(edit: Effect.Effect<void, E>, after: number, when: (info: GenerationInfo) => boolean) =>
                edit.pipe(
                  Effect.andThen(
                    Effect.timeoutOption(
                      kernel.generations.pipe(
                        Stream.filter(info => info.id > after && when(info)),
                        Stream.runHead,
                      ),
                      '1 second',
                    ),
                  ),
                  Effect.map(Option.flatten),
                  Effect.flatMap(found => (Option.isSome(found) ? Effect.succeed(found.value) : Effect.fail('no generation yet' as const))),
                  Effect.retry({ times: 20 }),
                )
              /** Whether a generation's changes name the plugin `id` a config edit reshaped. */
              const touched = (info: GenerationInfo, id: string) => info.changes.removed.concat(info.changes.changed).some(changed => changed.startsWith(id))
              const baseline = yield* kernel.generation

              const installed = yield* untilGeneration(fs.writeFileString(path.join(plugins, 'greet.plugin.ts'), droppedPlugin), baseline.id, info =>
                info.plugins.some(plugin => plugin.id === 'greet'),
              )
              assert.isAbove(installed.id, baseline.id)
              assert.strictEqual(yield* kernel.invokeEncoded('greet.say', {}), 'hello', 'the new plugin serves without a restart')

              // A plain file write, as an editor or another shell makes it: never a `config.set` through notrecode.
              const applied = yield* untilGeneration(
                fs.writeFileString(configFile, JSON.stringify({ plugins: { builtin: { inbox: { enabled: false } } } })),
                installed.id,
                info => touched(info, 'inbox'),
              )
              const ids = (yield* kernel.operations).map(operation => operation.id)
              assert.isFalse(
                ids.some(id => id.startsWith('inbox.')),
                `the config edit applies in generation ${applied.id}`,
              )
            }),
          longLived,
        ).pipe(Effect.provide(environment(dirs)))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One in-process boot of the full CLI runtime, a plugin module load and two watched generations.
    60_000,
  )
})
