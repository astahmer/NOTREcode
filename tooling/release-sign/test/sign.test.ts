import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, expect, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { Signature } from 'effect/crypto'
import { cryptography, generateReleaseKey, signDist, signatureFile, sumsFile } from '../sign.ts'

/**
 * `tooling/release-sign` writes the one artifact `notre update` checks: `SHA256SUMS.sig`, base64 of the Ed25519 signature
 * over the exact bytes of `SHA256SUMS`. The workflow's step cannot run here (`Unverified: release-cli.yml signing step`),
 * so what these tests prove is what it produces: a key it mints signs a dist's checksum file, any reader holding the
 * public half verifies it, and one byte of change stops verifying.
 */

const encoder = new TextEncoder()
const fromBase64 = (text: string) => Uint8Array.from(atob(text.trim()), char => char.charCodeAt(0))

/** Whether `signature` (the `.sig` file's base64 text) is the release key's signature over these bytes. */
const verifies = (input: { readonly sums: string; readonly signature: string; readonly publicKey: string }) =>
  Effect.gen(function* () {
    const service = yield* Signature.Signature
    const publicKey = yield* Signature.publicKey(Signature.ed25519, fromBase64(input.publicKey))
    return yield* service.verify(publicKey, fromBase64(input.signature), encoder.encode(input.sums))
  }).pipe(Effect.provide(cryptography))

const layer = Layer.mergeAll(NodeServices.layer, cryptography)

describe('the release signature', () => {
  it.effect('a minted release key signs a checksum file that its public half verifies', () =>
    Effect.gen(function* () {
      const key = yield* generateReleaseKey()
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dist = yield* fs.makeTempDirectoryScoped({ prefix: 'release-sign-' })
      const sums = `${'a'.repeat(64)}  notre-linux-x64\n${'b'.repeat(64)}  notre-darwin-arm64\n`
      yield* fs.writeFileString(path.join(dist, sumsFile), sums)

      const written = yield* signDist({ dir: dist, seed: key.seed })

      expect(written.signature).toBe(path.join(dist, signatureFile))
      const signature = yield* fs.readFileString(written.signature)
      // The file ends like every other release asset, and holds nothing but the base64 signature.
      expect(signature.endsWith('\n')).toBe(true)
      expect(signature.trim()).toMatch(/^[A-Za-z0-9+/]+={0,2}$/u)
      expect(yield* verifies({ sums, signature, publicKey: key.publicKey })).toBe(true)

      // The signature covers the bytes, not the file name: one changed character and it no longer verifies.
      expect(yield* verifies({ sums: sums.replace('aaaa', 'aaab'), signature, publicKey: key.publicKey })).toBe(false)
      // A different key is a different signer, even over the same bytes.
      const other = yield* generateReleaseKey()
      expect(yield* verifies({ sums, signature, publicKey: other.publicKey })).toBe(false)
    }).pipe(Effect.provide(layer)),
  )
})
