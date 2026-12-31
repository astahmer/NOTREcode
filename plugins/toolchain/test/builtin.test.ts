import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { toolchainBuiltin } from '../src/builtin.ts'
import { toolchainPackageManagers, toolchainPlan, toolchainRequirements, toolchainUpdate } from '../src/contracts.ts'

describe('the toolchain built-in', () => {
  it.effect('is on by default, owns the toolchain operations and keeps upgrades off until configured', () =>
    Effect.gen(function* () {
      assert.strictEqual(toolchainBuiltin.id, 'toolchain')
      assert.isTrue(toolchainBuiltin.enabledByDefault)
      assert.deepStrictEqual(toolchainBuiltin.manifest.capabilities.operations, ['toolchain.*'])
      assert.deepStrictEqual(toolchainBuiltin.manifest.capabilities.permissions, ['fs', 'process'])

      const off = yield* Schema.decodeUnknownEffect(toolchainBuiltin.config)({})
      assert.isUndefined(off.toolchainUpdate)
      const on = yield* Schema.decodeUnknownEffect(toolchainBuiltin.config)({ toolchainUpdate: true })
      assert.isTrue(on.toolchainUpdate)
      const [plugin] = yield* Effect.promise(() => toolchainBuiltin.load(on))
      assert.strictEqual(plugin?.id, 'toolchain')
      assert.deepStrictEqual(
        (plugin?.operations ?? []).map(operation => operation.id),
        [toolchainRequirements.id, toolchainPackageManagers.id, toolchainPlan.id, toolchainUpdate.id],
      )
    }),
  )
})
