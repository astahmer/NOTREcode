import { assert, describe, it } from '@effect/vitest'
import { relayBuiltin } from '@notrecode/relay/builtin'
import { Effect, Schema } from 'effect'
import { pairingBuiltin } from '@notrecode/pairing/builtin'
import { pairingAccept, pairingDecide, pairingMethods, pairingOffer, pairingRequests, pairingWatch } from '@notrecode/pairing/contracts'

describe('the pairing built-in', () => {
  it.effect('stays off by default, owns pairing.* and loads the pairing plugin from its own package', () =>
    Effect.gen(function* () {
      assert.strictEqual(pairingBuiltin.id, 'pairing')
      assert.isFalse(pairingBuiltin.enabledByDefault)
      assert.deepStrictEqual(pairingBuiltin.manifest.capabilities.operations, ['pairing.*'])
      const config = yield* Schema.decodeUnknownEffect(pairingBuiltin.config)({})
      assert.deepStrictEqual(config, {})
      const plugins = yield* Effect.promise(() => pairingBuiltin.load())
      assert.deepStrictEqual(
        plugins.map(plugin => plugin.id),
        ['pairing'],
      )
      assert.deepStrictEqual(
        plugins[0]?.operations?.map(operation => operation.id),
        [pairingMethods.id, pairingOffer.id, pairingAccept.id, pairingRequests.id, pairingDecide.id, pairingWatch.id],
      )
    }),
  )

  it.effect('relay requires pairing and no longer loads it itself', () =>
    Effect.gen(function* () {
      assert.deepInclude(relayBuiltin.manifest.requires.plugins, 'pairing')
      const config = yield* Schema.decodeUnknownEffect(relayBuiltin.config)({})
      const plugins = yield* Effect.promise(() => relayBuiltin.load(config))
      assert.deepStrictEqual(
        plugins.map(plugin => plugin.id),
        ['relay'],
      )
    }),
  )
})
