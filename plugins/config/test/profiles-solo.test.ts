import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { pluginManagerBuiltin } from '@notrecode/plugin-manager/builtin'
import { sharingStatus } from '@notrecode/plugin-manager/contracts'
import { distributionBuiltins, local } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect'
import { withConfigBuiltin } from '../src/builtin.ts'
import { profilesUse } from '../src/profile-contracts.ts'

/** The distribution's built-ins with this plugin and the plugin manager, as `notre` composes them. */
const builtins = [...withConfigBuiltin(await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))), pluginManagerBuiltin]

const owner = withInvocation({ participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'profiles-solo' })

/**
 * `minimal` chosen by name (multiplayer M64, D155): the solo set is `minimal`, so `notre profiles use minimal` on a home
 * that shares is the way back to solo. It goes through the plugin manager's `sharing.stop`, the same write Switch back to
 * solo makes, then names the profile; `sharing.status` reads solo on minimal.
 */
describe('profiles.use minimal in a runtime', () => {
  it.live(
    'on a home that shares, profiles.use minimal turns sharing off through sharing.stop, then writes minimal',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-profiles-solo-' })
        const home = path.join(root, 'home')
        const file = path.join(home, 'config.json')
        yield* fs.makeDirectory(home, { recursive: true })
        yield* fs.writeFileString(file, JSON.stringify({ sharing: true }))
        const environment = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } }))
        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.strictEqual((yield* kernel.invoke(sharingStatus, {})).mode, 'shared')
          const used = yield* kernel.invoke(profilesUse, { name: 'minimal' }).pipe(owner)
          assert.deepInclude(used, { name: 'minimal', previous: null, key: 'profile.default' })
          assert.include(used.hint, 'solo set')
          const solo = yield* kernel.invoke(sharingStatus, {})
          assert.deepStrictEqual([solo.on, solo.mode, solo.profile], [false, 'solo', 'minimal'])
          // Already solo: choosing it again writes nothing more and stops nothing.
          yield* kernel.invoke(profilesUse, { name: 'minimal' }).pipe(owner)
        }).pipe(Effect.provide(local({ project: null, builtins: () => builtins, pluginLoad: 'off' }).pipe(Layer.provide(environment))))
        assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(file)), { sharing: false, profile: { default: 'minimal' } })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots a local runtime with every built-in, twice swapped live: seconds on a loaded machine.
    30_000,
  )
})
