import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, Exit, Path } from 'effect'
import { devPlugins } from '../src/server/dev-runtime.ts'

/**
 * Safe mode reaches the web dev host: `NOTRECODE_SAFE=1` (`notre --safe`, or the variable a shell exports) boots the core
 * plugins only, so the plugin files `NOTRECODE_WEB_PLUGINS` names are dropped before anything imports them. The fixture
 * throws on evaluation, which is how this test sees a load that must not happen.
 */

/** The fixture's filesystem path: `NOTRECODE_WEB_PLUGINS` takes paths, not URLs, and `devPlugins` resolves them. */
const fixturePath = Effect.map(Path.Path, path => path.resolve(import.meta.dirname, 'fixtures', 'throwing-dev-plugin.ts'))

/** `devPlugins` under one environment record, as the dev host reads it: the record is the whole ConfigProvider. */
const runDevPlugins = (environment: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fixture = yield* fixturePath
    return yield* devPlugins.pipe(
      Effect.exit,
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ NOTRECODE_WEB_PLUGINS: fixture, ...environment }))),
    )
  }).pipe(Effect.provide(NodeServices.layer))

describe('web dev safe mode', () => {
  it.effect('dev plugins stay unloaded under NOTRECODE_SAFE', () =>
    Effect.gen(function* () {
      const exit = yield* runDevPlugins({ NOTRECODE_SAFE: '1' })
      assert.isTrue(Exit.isSuccess(exit), 'safe mode drops the dev plugin list instead of importing it')
      assert.deepStrictEqual(Exit.isSuccess(exit) ? exit.value : undefined, [], 'nothing is loaded besides the demo tools')
    }),
  )

  it.effect('the same list loads without NOTRECODE_SAFE, so the check above proves the switch', () =>
    Effect.gen(function* () {
      const exit = yield* runDevPlugins({})
      assert.isTrue(Exit.isFailure(exit), 'a dev plugin loads when safe mode is off')
      const rendered = Exit.isFailure(exit) ? String(exit.cause) : ''
      assert.include(rendered, 'a dev plugin must never load', "the fixture's own failure shows it was evaluated")
    }),
  )
})
