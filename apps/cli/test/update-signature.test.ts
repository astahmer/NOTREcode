import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, expect, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Option, Path, Ref } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { SecureRandom, Signature } from 'effect/crypto'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { cliErrors } from '../src/errors.ts'
import { ReleaseSwap } from '../src/lkg/swap.ts'
import { verifyReleaseSums } from '../src/release-key.ts'

/**
 * `notre update` on a released binary trusted `SHA256SUMS` alone, and a checksum published beside the bytes proves only
 * that the two agree: whoever can publish can publish both. The release now carries `SHA256SUMS.sig`, an Ed25519
 * signature over the exact bytes of `SHA256SUMS`, signed by the release workflow's key whose public half is a constant in
 * the CLI. A local release fixture (the GitHub releases shape, over loopback) signed by a key this test injects stands in
 * for the workflow, so what is proven is the check itself: the release that key signed installs, a `SHA256SUMS` whose
 * bytes changed after signing is refused, a release with no `.sig` is refused, and `--allow-unsigned` is the one way past
 * either refusal.
 */

const platform = globalThis.process.platform
const arch = globalThis.process.arch

const hostAsset = Option.getOrThrowWith(
  ReleaseSwap.targetOf({ platform, arch }),
  () => new Error(`notrecode publishes darwin and linux binaries; this host is ${platform}/${arch}`),
)

/** A shell script standing in for a release binary: it prints the version it was built for, so the boot check is real. */
const stub = (version: string) => `#!/bin/sh\nprintf 'notre ${version}\\n'\n`

const encode = (text: string) => new TextEncoder().encode(text)

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))

const crypto = Layer.mergeAll(Digest.layerWebCrypto, Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)))

const sha256 = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest
    return yield* digest.digestHex(Digest.sha256, bytes)
  }).pipe(Effect.provide(Digest.layerWebCrypto))

/** The release key of this test: its seed signs here, its public half is what the CLI's constant holds in production. */
const releaseKey = () =>
  Effect.gen(function* () {
    const service = yield* Signature.Signature
    const pair = yield* service.generateKeyPair(Signature.ed25519)

    return { seed: yield* Signature.toBytes(pair.privateKey), publicKey: toBase64(yield* Signature.toBytes(pair.publicKey)) }
  })

/** The `SHA256SUMS.sig` file: base64 of the 64-byte Ed25519 signature over exactly these bytes, then a newline. */
const sign = (input: { readonly seed: Uint8Array; readonly text: string }) =>
  Effect.gen(function* () {
    const service = yield* Signature.Signature
    const privateKey = yield* Signature.privateKey(Signature.ed25519, input.seed)

    return `${toBase64(yield* service.sign(privateKey, encode(input.text)))}\n`
  })

/**
 * One `cli-v0.0.2` release publishing this host's asset and its `SHA256SUMS`, plus `SHA256SUMS.sig` when `signature` is
 * given: a release that publishes no `.sig` is a release nobody signed.
 */
const releaseServer = (options: { readonly sums: string; readonly signature?: string | undefined }) =>
  Effect.gen(function* () {
    const listings = yield* Ref.make('')
    const binary = encode(stub('0.0.2'))
    const context = yield* Layer.build(NodeHttpServer.layerTest)
    const baseUrl = yield* Effect.gen(function* () {
      yield* HttpServer.serveEffect(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const url = request.url
          if (url.endsWith('/releases')) return HttpServerResponse.text(yield* Ref.get(listings))

          if (url.endsWith('/cli-v0.0.2/SHA256SUMS')) return HttpServerResponse.text(options.sums)
          if (url.endsWith('/cli-v0.0.2/SHA256SUMS.sig') && options.signature !== undefined) return HttpServerResponse.text(options.signature)
          if (url.endsWith(`/cli-v0.0.2/notre-${hostAsset}`)) return HttpServerResponse.uint8Array(binary)
          return HttpServerResponse.text('not found', { status: 404 })
        }),
      )
      const address = yield* HttpServer.addressFormattedWith(value => Effect.succeed(value))
      const assets = [
        { name: `notre-${hostAsset}`, browser_download_url: `${address}/cli-v0.0.2/notre-${hostAsset}` },
        { name: 'SHA256SUMS', browser_download_url: `${address}/cli-v0.0.2/SHA256SUMS` },
        ...(options.signature === undefined ? [] : [{ name: 'SHA256SUMS.sig', browser_download_url: `${address}/cli-v0.0.2/SHA256SUMS.sig` }]),
      ]
      yield* Ref.set(listings, JSON.stringify([{ tag_name: 'cli-v0.0.2', draft: false, prerelease: false, assets }]))

      return address
    }).pipe(Effect.provideContext(context))

    return { apiUrl: `${baseUrl}/releases`, sumsUrl: `${baseUrl}/cli-v0.0.2/SHA256SUMS` }
  })

/**
 * The upgrade's signature check, with this test's key standing in for the constant the CLI ships: the swap calls it before
 * it trusts any hash `SHA256SUMS` lists.
 */
const checkedWith =
  (publicKey: string, allowUnsigned = false) =>
  (input: { readonly sums: string; readonly sumsUrl: string }) =>
    verifyReleaseSums({ ...input, publicKey, allowUnsigned })

/** An installation of `notre 0.0.1`: the binary a swap replaces, and the LKG store beside it. */
const installation = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-upgrade-signature-' })
    const target = path.join(scratch, 'bin', 'notre')
    yield* fs.makeDirectory(path.dirname(target), { recursive: true })
    yield* fs.writeFileString(target, stub('0.0.1'))
    yield* fs.chmod(target, 0o755)

    return { scratch, target, store: path.join(scratch, 'lkg') }
  })

describe('notre update: the release signature', () => {
  it.effect('a release signed by the release key installs', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const installed = yield* installation()
      const key = yield* releaseKey()
      const sums = `${yield* sha256(encode(stub('0.0.2')))}  notre-${hostAsset}\n`
      const release = yield* releaseServer({ sums, signature: yield* sign({ seed: key.seed, text: sums }) })

      const swapped = yield* ReleaseSwap.swap({
        target: installed.target,
        store: installed.store,
        platform,
        arch,
        apiUrl: release.apiUrl,
        verifySums: checkedWith(key.publicKey),
        apply: true,
      })

      expect(swapped.version).toBe('0.0.2')
      expect(yield* fs.readFileString(installed.target)).toBe(stub('0.0.2'))
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, crypto))),
  )

  it.effect('a release that publishes no SHA256SUMS.sig is refused, and the refusal names --allow-unsigned', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const installed = yield* installation()
      const key = yield* releaseKey()
      const sums = `${yield* sha256(encode(stub('0.0.2')))}  notre-${hostAsset}\n`
      const release = yield* releaseServer({ sums })

      // Rendered the way the CLI renders it, so the message and the recovery path are the ones a person reads.
      const refused = cliErrors.renderError(
        yield* Effect.flip(
          ReleaseSwap.swap({
            target: installed.target,
            store: installed.store,
            platform,
            arch,
            apiUrl: release.apiUrl,
            verifySums: checkedWith(key.publicKey),
            apply: true,
          }),
        ),
      )

      expect(refused.message).toContain('SHA256SUMS.sig')
      expect(refused.hint).toContain('--allow-unsigned')
      expect(yield* fs.readFileString(installed.target)).toBe(stub('0.0.1'))
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, crypto))),
  )

  it.effect('a SHA256SUMS whose bytes changed after signing is refused, and the refusal names --allow-unsigned', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const installed = yield* installation()
      const key = yield* releaseKey()
      const signed = `${yield* sha256(encode(stub('0.0.2')))}  notre-${hostAsset}\n`
      // One byte flipped: the hash the release advertises is no longer the hash that was signed.
      const served = `${signed.slice(0, 63)}${signed[63] === '0' ? '1' : '0'}${signed.slice(64)}`
      const release = yield* releaseServer({ sums: served, signature: yield* sign({ seed: key.seed, text: signed }) })

      // Rendered the way the CLI renders it, so the message and the recovery path are the ones a person reads.
      const refused = cliErrors.renderError(
        yield* Effect.flip(
          ReleaseSwap.swap({
            target: installed.target,
            store: installed.store,
            platform,
            arch,
            apiUrl: release.apiUrl,
            verifySums: checkedWith(key.publicKey),
            apply: true,
          }),
        ),
      )

      expect(refused.message).toContain('SHA256SUMS')
      expect(refused.hint).toContain('--allow-unsigned')
      expect(yield* fs.readFileString(installed.target)).toBe(stub('0.0.1'))
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, crypto))),
  )

  it.effect('--allow-unsigned is the one way past a release nobody signed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const installed = yield* installation()
      const key = yield* releaseKey()
      const sums = `${yield* sha256(encode(stub('0.0.2')))}  notre-${hostAsset}\n`
      const release = yield* releaseServer({ sums })

      const swapped = yield* ReleaseSwap.swap({
        target: installed.target,
        store: installed.store,
        platform,
        arch,
        apiUrl: release.apiUrl,
        verifySums: checkedWith(key.publicKey, true),
        apply: true,
      })

      expect(swapped.version).toBe('0.0.2')
      expect(yield* fs.readFileString(installed.target)).toBe(stub('0.0.2'))
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, crypto))),
  )

  /** With no key passed, the check uses the shipped release key, which no fixture key can impersonate. */
  it.effect('the shipped release key refuses a release another key signed, and --allow-unsigned gets past it', () =>
    Effect.gen(function* () {
      const key = yield* releaseKey()
      const sums = `${yield* sha256(encode(stub('0.0.2')))}  notre-${hostAsset}\n`
      const release = yield* releaseServer({ sums, signature: yield* sign({ seed: key.seed, text: sums }) })

      const refused = cliErrors.renderError(yield* Effect.flip(verifyReleaseSums({ sums, sumsUrl: release.sumsUrl, allowUnsigned: false })))
      expect(refused.message).toContain('does not sign this SHA256SUMS')
      expect(refused.hint).toContain('--allow-unsigned')

      const verdict = yield* verifyReleaseSums({ sums, sumsUrl: release.sumsUrl, allowUnsigned: true })
      expect(verdict).toBe('unsigned')
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, crypto))),
  )
})
