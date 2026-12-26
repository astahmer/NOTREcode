import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { bundleCopy, cliBundle, runNotre } from '@notrecode/cli-testing/served'
import { startOwnedServe } from '@notrecode/serve-testing/owned-serve'
import { Effect, FileSystem, Option, Path, Schedule } from 'effect'

/**
 * `plugins.imports: 'closure'` out of the shipped bundle, which never carries Vite: started inside a checkout it takes the
 * checkout's, anywhere else plugin files keep loading as with 'file' and the plugin list and `notre doctor` say so. A run
 * from source finds Vite beside the package and proves neither.
 */

/** A plugin that writes the word its helper exports each time a generation sets it up. */
const plugin = (said: string) => `import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem } from 'effect'
import { word } from './lib/word.ts'
export default definePlugin({
  id: 'speaker',
  version: '1.0.0',
  setup: Effect.flatMap(FileSystem.FileSystem, fs => Effect.as(fs.writeFileString(${JSON.stringify(said)}, word), [])),
})
`

/** A server from a copy of the bundle under `parent`, with the plugin above in its home. */
const serving = (parent: 'checkout' | 'elsewhere') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-plugin-imports-' })
    const { dist, home } = yield* bundleCopy({
      bundle: yield* cliBundle,
      parent: parent === 'checkout' ? path.join(import.meta.dirname, '..', '.runtime') : outside,
    })
    const plugins = path.join(home, 'plugins')
    const said = path.join(home, 'said')
    const say = (word: string) => fs.writeFileString(path.join(plugins, 'lib', 'word.ts'), `export const word = '${word}'\n`)
    yield* fs.makeDirectory(path.join(plugins, 'lib'), { recursive: true })
    yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ plugins: { imports: 'closure', load: 'watch' } }))
    yield* fs.writeFileString(path.join(plugins, 'speaker.plugin.ts'), plugin(said))
    yield* say('one')
    const bundle = path.join(dist, 'notre.mjs')
    const server = yield* startOwnedServe({ bundle, home, cwd: outside, env: { NOTRECODE_SHARED_SERVER: 'off' }, args: ['--no-hot'] })
    const heard = (word: string) =>
      Effect.orElseSucceed(fs.readFileString(said), () => '').pipe(
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text === word }),
        Effect.timeoutOption('20 seconds'),
        Effect.flatMap(
          Option.match({
            onSome: () => Effect.void,
            onNone: () => Effect.flatMap(server.stderr, text => Effect.die(new Error(`the plugin never said ${word}\n${text}`))),
          }),
        ),
      )
    const notre = (...args: ReadonlyArray<string>) => runNotre({ bundle, home, cwd: outside, args })

    return { say, heard, notre }
  })

const fallback = "plugins.imports is 'closure', but this notre has no Vite"

describe("plugins.imports: 'closure' from the build", () => {
  it.live(
    'a bundle inside a checkout loads plugin files through its Vite: saving a helper alone reloads the plugin',
    () =>
      Effect.gen(function* () {
        const { say, heard, notre } = yield* serving('checkout')
        yield* heard('one')
        yield* say('two')
        yield* heard('two')
        assert.notInclude((yield* notre('plugins', 'list')).stdout, fallback)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // The bundle build, a server start and a command.
    300_000,
  )

  it.live(
    'a bundle anywhere else keeps the plugin working, and the plugin list and notre doctor name the next step',
    () =>
      Effect.gen(function* () {
        const { heard, notre } = yield* serving('elsewhere')
        yield* heard('one')
        for (const command of [['plugins', 'list'], ['doctor']]) {
          const ran = yield* notre(...command)
          assert.include(ran.stdout, fallback, `${command.join(' ')}\n${ran.stderr}`)
          assert.include(ran.stdout, 'notre config set plugins.imports file', command.join(' '))
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // The bundle build, a server start and two commands.
    300_000,
  )
})
