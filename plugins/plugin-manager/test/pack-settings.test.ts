import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { packsInstall, packsPreview, packsRemove } from '../src/contracts.ts'
import { PackSettings } from '../src/pack-engine.ts'
import { managerBuiltins, scratch, session } from './harness.ts'

const profile = { builtins: () => withConfigBuiltin(managerBuiltins), onlyBuiltins: ['config', 'plugin-manager'], pluginLoad: 'off' as const }

const packOf = (settings: Record<string, Schema.Json>) => ({
  format: 'notrecode.pack' as const,
  schema: 2 as const,
  name: 'setting-kit',
  description: 'A pack that sets settings.',
  settings,
})

describe('pack settings', () => {
  it('a pack setting for an unknown key fails with a did-you-mean', () => {
    const keys = ['cli.defaultInterface', 'tui.mouse']
    assert.isNull(PackSettings.keyProblem(keys, 'cli.defaultInterface'))
    const problem = PackSettings.keyProblem(keys, 'cli.defaultInterfce')
    assert.strictEqual(problem?.message, 'unknown setting cli.defaultInterfce')
    assert.include(problem?.hint ?? '', 'Did you mean cli.defaultInterface?')
  })

  it.live(
    'plans each setting, applies it in the config transaction, and removes back the earlier value including was unset',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        const configFile = path.join(dirs.home, 'config.json')
        const initial = { tui: { mouse: false } }
        yield* fs.writeFileString(configFile, JSON.stringify(initial))

        yield* session({
          home: dirs.home,
          profile,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const pack = packOf({ 'cli.defaultInterface': 'tui', 'tui.mouse': true })

            const plan = yield* kernel.invoke(packsPreview, { pack })
            assert.deepStrictEqual(
              plan.items.map(item => `${item.kind} ${item.action} ${item.id}`),
              ['setting add cli.defaultInterface', 'setting change tui.mouse'],
            )
            assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(configFile)), initial, 'preview writes nothing')

            const installed = yield* kernel.invoke(packsInstall, { pack, confirm: true })
            assert.strictEqual(installed.pack, 'setting-kit')
            assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(configFile)), {
              cli: { defaultInterface: 'tui' },
              tui: { mouse: true },
            })

            const removed = yield* kernel.invoke(packsRemove, { name: 'setting-kit', confirm: true })
            assert.includeMembers(
              removed.items.map(item => `${item.outcome} ${item.kind} ${item.id}`),
              ['removed setting cli.defaultInterface', 'restored setting tui.mouse'],
            )
            assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(configFile)), initial, 'remove puts the file back')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    // boots a kernel with config and plugin-manager: about 2 s idle, 12 s measured at load 2.8 per core
    30_000,
  )
})
