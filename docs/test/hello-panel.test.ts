import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiModule } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { local } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect'
import scratchpad from '../guide/hello-panel/src/plugin.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const scratchHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.join(import.meta.dirname, '..', '.runtime', `panel-${WallClock.randomId()}`)
  yield* fs.makeDirectory(root, { recursive: true })
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))

  return root
})

describe('the guide’s scratchpad plugin: UI with no web app change', () => {
  it.live(
    'declares a panel kind and a slot item, and serves its own ui/ modules',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          const entries = yield* kernel.invoke(uiContributions, {})
          assert.deepStrictEqual(
            entries.filter(entry => entry.plugin === 'scratchpad').map(entry => entry.id),
            ['scratchpad.note', 'scratchpad.status'],
          )
          const served = yield* kernel.invoke(uiModule, { plugin: 'scratchpad', path: 'ui/note.js' })
          assert.include(served.source, 'export default api')
          const refused = yield* Effect.flip(kernel.invoke(uiModule, { plugin: 'scratchpad', path: 'src/plugin.ts' }))
          assert.strictEqual(refused._tag, 'UiModuleUnavailable')
          // The page hosts what each body draws as an Effect UI island: `docs/guide/hello-panel/test/ui.test.ts` loads them
          // through the registry and mounts both.
        }).pipe(
          Effect.provide(
            local({ project: null, pluginLoad: 'off', plugins: [scratchpad] }).pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))),
            ),
          ),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A runtime boot with every built-in (SQLite migrations included): seconds on a loaded machine.
    30_000,
  )
})
