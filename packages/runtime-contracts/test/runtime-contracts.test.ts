import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { ConfigProvider, Effect, Layer, Option, Redacted, Schema } from 'effect'
import { ApprovalMode, ApprovalModes } from '../src/approvals.ts'
import { configResolve, resolveSetting } from '../src/config-resolve.ts'
import { layerEnvSecrets, Secrets } from '../src/secrets.ts'

const settingsPlugin = (value: Schema.Json) =>
  definePlugin({
    id: 'settings',
    version: '1',
    operations: [configResolve],
    setup: Effect.succeed([
      contribute(configResolve).impl({
        name: 'fixed',
        run: input => Effect.succeed({ key: input.key, value, source: 'installation' as const, apply: 'live' as const, threadScoped: false }),
      }),
    ]),
  })

describe('runtime contracts', () => {
  it('full access is `full-access` or its alias `full-auto`, nothing else', () => {
    assert.deepStrictEqual(
      ApprovalMode.literals.map(mode => [mode, ApprovalModes.isFullAccess(mode)]),
      [
        ['ask', false],
        ['auto-edit', false],
        ['auto-review', false],
        ['full-auto', true],
        ['full-access', true],
      ],
    )
  })

  it.effect('a secret reference resolves from its mapped variable, redacted; an unset one names the variable to export', () =>
    Effect.gen(function* () {
      const secrets = yield* Secrets
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:TOKEN')), 'mapped')
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:other')), 'fallback')
      const missing = yield* Effect.flip(secrets.resolve('secret:NOPE'))
      assert.strictEqual(missing.variable, 'NOTRECODE_SECRET_NOPE')
      assert.include(missing.message, 'export NOTRECODE_SECRET_NOPE')
    }).pipe(
      Effect.provide(
        layerEnvSecrets({ mapping: { TOKEN: 'MY_TOKEN' } }).pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { MY_TOKEN: 'mapped', NOTRECODE_SECRET_OTHER: 'fallback' } }))),
        ),
      ),
    ),
  )

  it.effect('resolveSetting reads through config.resolve: none on a bare kernel or an invalid value, the decoded value otherwise', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const read = resolveSetting({ key: 'approvals.mode', schema: ApprovalMode })
        assert.isTrue(Option.isNone(yield* read.pipe(Effect.provideServiceEffect(Kernel, makeKernel([])))))
        assert.deepStrictEqual(yield* read.pipe(Effect.provideServiceEffect(Kernel, makeKernel([settingsPlugin('full-access')]))), Option.some('full-access'))
        assert.isTrue(Option.isNone(yield* read.pipe(Effect.provideServiceEffect(Kernel, makeKernel([settingsPlugin('sometimes')])))))
      }),
    ),
  )
})
