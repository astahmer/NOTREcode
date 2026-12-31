import { Effect, FileSystem, Layer, Path } from 'effect'
import { SecureRandom, Signature } from 'effect/crypto'

/**
 * The release signature: Ed25519 over the exact bytes of the `SHA256SUMS` file `apps/cli/build.ts --targets` writes, kept
 * beside it as `SHA256SUMS.sig` — base64 of the 64-byte signature, then a newline. The same primitive and key shape as
 * the task cache's per-machine keys (`tooling/cache/keys.ts`): one base64 seed is the secret, one base64 public key is
 * what a reader trusts. Here the seed is the release workflow's `secrets.NOTRECODE_RELEASE_SIGNING_KEY` and the public half
 * is the constant in `apps/cli/src/release-key.ts`, so `notre update` can refuse a release nobody signed.
 *
 * A checksum published beside the bytes proves only that the two agree: whoever can publish can publish both. The
 * signature is what a keyholder had to make, so a leaked upload token, a compromised bucket or a rerouted mirror cannot
 * hand out an installable release.
 */

/** The two files the signature covers: the hashes the build wrote, and the signature over their exact bytes. */
export const sumsFile = 'SHA256SUMS'
export const signatureFile = 'SHA256SUMS.sig'

const encoder = new TextEncoder()
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const fromBase64 = (text: string) => Uint8Array.from(atob(text.trim()), char => char.charCodeAt(0))

/** Where every step below runs: signing is WebCrypto, and minting a key needs a source of randomness. */
export const cryptography = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))

/** `SHA256SUMS.sig` as it is written: base64 of the signature, then a newline like every other release asset. */
const signatureText = (signature: Uint8Array) => `${toBase64(signature)}\n`

/** Signs these exact `SHA256SUMS` bytes with the release seed (base64 of the 32-byte seed). */
const signSums = (input: { readonly sums: string; readonly seed: string }) =>
  Effect.gen(function* () {
    const service = yield* Signature.Signature
    const privateKey = yield* Signature.privateKey(Signature.ed25519, fromBase64(input.seed))

    return signatureText(yield* service.sign(privateKey, encoder.encode(input.sums)))
  }).pipe(Effect.provide(cryptography))

/**
 * A fresh release key: the seed is what `secrets.NOTRECODE_RELEASE_SIGNING_KEY` holds (printed once, to be pasted into the
 * repository's secret store) and the public half is the constant `apps/cli/src/release-key.ts` publishes.
 */
export const generateReleaseKey = () =>
  Effect.gen(function* () {
    const service = yield* Signature.Signature
    const pair = yield* service.generateKeyPair(Signature.ed25519)

    return { seed: toBase64(yield* Signature.toBytes(pair.privateKey)), publicKey: toBase64(yield* Signature.toBytes(pair.publicKey)) }
  }).pipe(Effect.provide(cryptography))

/** Reads `<dir>/SHA256SUMS` and writes `<dir>/SHA256SUMS.sig` beside it; returns the path it wrote. */
export const signDist = Effect.fn('sign dist')(function* (input: { readonly dir: string; readonly seed: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const sums = path.join(input.dir, sumsFile)
  const signature = path.join(input.dir, signatureFile)
  const text = yield* fs.readFileString(sums)
  // The signature covers the file's bytes as they sit on disk, so the read is the one the release ships.
  yield* fs.writeFileString(signature, yield* signSums({ sums: text, seed: input.seed }))

  return { sums, signature }
})
