import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { SecureRandom, Signature } from 'effect/crypto'
import { Hex } from 'effect/encoding'
import { verifyInteractionSignature } from '@notrecode/chat-relay/discord-signature'

const crypto = Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))
const utf8 = new TextEncoder()

describe('verifyInteractionSignature', () => {
  it.effect('accepts Ed25519 over timestamp + body and refuses anything else, including unreadable hex', () =>
    Effect.gen(function* () {
      const signature = yield* Signature.Signature
      const keys = yield* signature.generateKeyPair(Signature.ed25519)
      const publicKey = Hex.encode(yield* Signature.toBytes(keys.publicKey))
      const body = '{"type":1}'
      const timestamp = '1700000000'
      const signed = Hex.encode(yield* signature.sign(keys.privateKey, utf8.encode(`${timestamp}${body}`)))
      assert.isTrue(yield* verifyInteractionSignature({ publicKey, signature: signed, timestamp, body }))
      assert.isFalse(yield* verifyInteractionSignature({ publicKey, signature: signed, timestamp: '1700000001', body }))
      assert.isFalse(yield* verifyInteractionSignature({ publicKey, signature: signed, timestamp, body: '{"type":2}' }))
      assert.isFalse(yield* verifyInteractionSignature({ publicKey, signature: 'not hex', timestamp, body }))
      assert.isFalse(yield* verifyInteractionSignature({ publicKey: 'abcd', signature: signed, timestamp, body }))
    }).pipe(Effect.provide(crypto)),
  )
})
