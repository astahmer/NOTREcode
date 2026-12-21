import { RuntimeConfig, TrustStore } from '@notrecode/runtime-contracts/services'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CallerGrant, CallerOwner, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { human } from '@notrecode/kernel-test/invocation'
import { distributionBuiltins, layerEnvSecrets, loadConfig, makeProjectTrust } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Scope } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { withConfigBuiltin } from '../src/builtin.ts'
import { configDiff, configGet, configHistory, configSchema, configSearch, configSet } from '../src/contracts.ts'
import { configPlugin } from '../src/plugin.ts'

/** The distribution's built-in entries: `inbox.email` comes from the inbox entry's config Schema. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const email = {
  smtp: { host: '127.0.0.1', port: 2525, security: 'none' },
  from: 'notre@home.test',
  recipients: { owner: 'owner@home.test', josselin: 'josselin@home.test', bob: 'bob@home.test' },
}

/** A remote member reaching the kernel through a server: a granted credential, never the owner's. */
const asMember = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(withInvocation(human('josselin')), Effect.provideService(CallerGrant, new Set(['config.get', 'config.search', 'config.diff', 'config.history'])))

const asOwner = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(withInvocation(human('owner')), Effect.provideService(CallerOwner, true))

/** A kernel with the config plugin over a fresh home, the owner having saved the relay with three addresses. */
const withConfig = <A, E>(use: (kernel: Effect.Success<ReturnType<typeof makeKernel>>) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'config-personal-' })
    return yield* Effect.gen(function* () {
      const config = yield* loadConfig({ project: null })
      const trust = yield* makeProjectTrust({ home, policy: { default: 'ask', reaskOnChange: true } }).pipe(Effect.provide(Digest.layerWebCrypto))
      const services = Layer.mergeAll(NodeServices.layer, layerEnvSecrets(), Layer.succeed(RuntimeConfig, config), Layer.succeed(TrustStore, trust))
      return yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([configPlugin({ builtins: withConfigBuiltin(builtinPlugins) })])
        yield* asOwner(kernel.invoke(configSet, { key: 'inbox.email', value: email, scope: 'installation' }))
        yield* asOwner(kernel.invoke(configSet, { key: 'inbox.email.recipients.bob', value: 'bob@elsewhere.test', scope: 'installation' }))
        return yield* use(kernel)
      }).pipe(Effect.provide(services))
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } }))))
  })

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

describe('per-person settings (M51)', () => {
  live('a member reads only their own mail address; the owner reads every one', () =>
    withConfig(kernel =>
      Effect.gen(function* () {
        const owner = yield* asOwner(kernel.invoke(configGet, { key: 'inbox.email' }))
        const ownerText = JSON.stringify(owner)
        assert.include(ownerText, 'owner@home.test')
        assert.include(ownerText, 'bob@elsewhere.test')

        const member = yield* asMember(kernel.invoke(configGet, { key: 'inbox.email' }))
        const setting = member.settings[0]
        assert.deepStrictEqual((setting?.value as { recipients: unknown }).recipients, { josselin: 'josselin@home.test' })
        assert.strictEqual((setting?.value as { from: unknown }).from, 'notre@home.test', 'the rest of the setting still reads')

        const views = [
          member,
          yield* asMember(kernel.invoke(configSearch, { query: 'inbox email' })),
          yield* asMember(kernel.invoke(configDiff, {})),
          yield* asMember(kernel.invoke(configHistory, {})),
        ]
        for (const view of views) {
          const text = JSON.stringify(view)
          assert.notInclude(text, 'owner@home.test')
          assert.notInclude(text, 'bob@home.test')
          assert.notInclude(text, 'bob@elsewhere.test')
        }
        assert.include(JSON.stringify(views[3]), 'josselin@home.test', 'their own address stays in the history')

        const schema = yield* asOwner(kernel.invoke(configSchema, { key: 'inbox.email' }))
        assert.strictEqual(schema.plugins[0]?.settings[0]?.saves, 'installation', 'never in a profile, whose reads do not narrow')
      }),
    ),
  )
})
