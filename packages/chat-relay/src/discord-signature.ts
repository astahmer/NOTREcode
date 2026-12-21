import { Effect, Result } from 'effect'
import { Signature } from 'effect/crypto'
import { Hex } from 'effect/encoding'

const utf8 = new TextEncoder()

/**
 * Discord's interaction handshake: Ed25519 over the timestamp header concatenated with the raw body, verified against
 * the application's public key. Anything unreadable — a hex string that is not hex, a key that is not a key, a signature
 * of the wrong length — is simply not verified. Shared by `notre serve`'s endpoint and the Cloudflare Worker's.
 */
export const verifyInteractionSignature = Effect.fn('discord interaction signature verify')(function* (options: {
  readonly publicKey: string
  readonly signature: string
  readonly timestamp: string
  readonly body: string
}) {
  const key = Hex.decode(options.publicKey)
  const signature = Hex.decode(options.signature)
  if (Result.isFailure(key) || Result.isFailure(signature)) return false
  const publicKey = yield* Signature.publicKey(Signature.ed25519, key.success).pipe(Effect.orElseSucceed(() => undefined))
  if (publicKey === undefined) return false
  const signatures = yield* Signature.Signature
  return yield* signatures.verify(publicKey, signature.success, utf8.encode(`${options.timestamp}${options.body}`)).pipe(Effect.orElseSucceed(() => false))
})
