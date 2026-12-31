import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, expect, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Option, Path, Ref } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { capture } from '../src/lkg/process.ts'
import { ReleaseSwap } from '../src/lkg/swap.ts'

/**
 * `notre update` on a released binary: a local release fixture (the GitHub releases shape, over loopback) stands in for
 * the repository, so what is proven is the swap itself — the newest `cli-v*` release is picked, its bytes are verified
 * against `SHA256SUMS`, they replace the running binary only after they boot, the bytes it replaced stay as the last
 * known good binary, and `--rollback` puts them back. A digest that does not match leaves the binary alone.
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

const sha256 = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest
    return yield* digest.digestHex(Digest.sha256, bytes)
  }).pipe(Effect.provide(Digest.layerWebCrypto))

interface Fixture {
  readonly baseUrl: string
  /** `…/releases`: the release list, in the shape `api.github.com/repos/<owner>/<repo>/releases` answers. */
  readonly apiUrl: string
  /** Every path the fixture was asked for, in order: the proof that an upgrade downloaded nothing. */
  readonly requests: Ref.Ref<ReadonlyArray<string>>
}

/**
 * A release server with two `cli-v*` releases beside each other: `0.0.1` (what the installation runs) and `0.0.2`
 * (what it must install). `sums` overrides the published hash, which is how a corrupt release is staged.
 */
const releaseServer = (options: { readonly sums?: string }) =>
  Effect.gen(function* () {
    const listings = yield* Ref.make('')
    const requests = yield* Ref.make<ReadonlyArray<string>>([])
    const newer = encode(stub('0.0.2'))
    const older = encode(stub('0.0.1'))
    const digest = yield* sha256(newer)
    const sums = options.sums ?? `${digest}  notre-${hostAsset}`
    const context = yield* Layer.build(NodeHttpServer.layerTest)
    const baseUrl = yield* Effect.gen(function* () {
      yield* HttpServer.serveEffect(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const url = request.url
          yield* Ref.update(requests, seen => [...seen, url])
          if (url.endsWith('/releases')) return HttpServerResponse.text(yield* Ref.get(listings))

          if (url.endsWith('/cli-v0.0.2/SHA256SUMS')) return HttpServerResponse.text(`${sums}\n`)
          if (url.endsWith(`/cli-v0.0.2/notre-${hostAsset}`)) return HttpServerResponse.uint8Array(newer)
          if (url.endsWith(`/cli-v0.0.1/notre-${hostAsset}`)) return HttpServerResponse.uint8Array(older)
          return HttpServerResponse.text('not found', { status: 404 })
        }),
      )
      const address = yield* HttpServer.addressFormattedWith(value => Effect.succeed(value))
      const release = (version: string) => ({
        tag_name: `cli-v${version}`,
        draft: false,
        prerelease: false,
        assets: [
          { name: `notre-${hostAsset}`, browser_download_url: `${address}/cli-v${version}/notre-${hostAsset}` },
          { name: 'SHA256SUMS', browser_download_url: `${address}/cli-v${version}/SHA256SUMS` },
        ],
      })
      // Newest first, as GitHub answers: the older release must not win.
      yield* Ref.set(listings, JSON.stringify([release('0.0.2'), release('0.0.1')]))

      return address
    }).pipe(Effect.provideContext(context))

    return { baseUrl, apiUrl: `${baseUrl}/releases`, requests } satisfies Fixture
  })

/** An installation of `notre 0.0.1`: the binary a swap replaces, and the LKG store beside it. */
const installation = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-upgrade-swap-' })
    const target = path.join(scratch, 'bin', 'notre')
    yield* fs.makeDirectory(path.dirname(target), { recursive: true })
    yield* fs.writeFileString(target, stub('0.0.1'))
    yield* fs.chmod(target, 0o755)

    return { scratch, target, store: path.join(scratch, 'lkg') }
  })

describe('notre update: the release binary', () => {
  it.effect('installs the newest cli-v release over the running binary, keeps it as LKG, and --rollback restores it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const installed = yield* installation()
      const release = yield* releaseServer({})

      const swapped = yield* ReleaseSwap.swap({
        target: installed.target,
        store: installed.store,
        platform,
        arch,
        apiUrl: release.apiUrl,
        apply: true,
      })

      // The newest release wins, and the bytes on disk are its bytes, not the fixture's older one.
      expect(swapped.version).toBe('0.0.2')
      expect(swapped.applied).toBe(true)
      expect(yield* fs.readFileString(installed.target)).toBe(stub('0.0.2'))
      expect(swapped.previous?.version).toBe('0.0.1')

      // An executable swap: the binary that is now at `target` runs and reports the release's version.
      const ran = yield* capture({ command: installed.target, args: ['--version'], cwd: installed.scratch, timeout: '30 seconds' })
      expect(ran.stdout.trim()).toBe('notre 0.0.2')
      expect(ran.exitCode).toBe(0)

      // Nothing half-written is left beside the binary.
      expect((yield* fs.readDirectory(path.dirname(installed.target))).sort()).toEqual(['notre', 'notre.previous'])

      const back = yield* ReleaseSwap.rollback({ store: installed.store })
      expect(back.version).toBe('0.0.1')
      expect(back.previous?.version).toBe('0.0.2')
      expect(yield* fs.readFileString(installed.target)).toBe(stub('0.0.1'))
      const restored = yield* capture({ command: installed.target, args: ['--version'], cwd: installed.scratch, timeout: '30 seconds' })
      expect(restored.stdout.trim()).toBe('notre 0.0.1')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('on the newest release, or ahead of it, it reports the running version and changes nothing', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const installed = yield* installation()
      const release = yield* releaseServer({})

      // The newest release *is* the running version: a swap would rewrite the same bytes and move the running binary
      // aside, so it reports the version and downloads nothing.
      const current = yield* ReleaseSwap.swap({
        target: installed.target,
        store: installed.store,
        platform,
        arch,
        apiUrl: release.apiUrl,
        current: '0.0.2',
        apply: true,
      })
      expect(current.action).toBe('current')
      expect(current.applied).toBe(false)
      expect(current.version).toBe('0.0.2')
      expect(yield* fs.readFileString(installed.target)).toBe(stub('0.0.1'))
      expect((yield* fs.readDirectory(path.dirname(installed.target))).sort()).toEqual(['notre'])
      expect(yield* fs.exists(path.join(installed.store, 'release.json'))).toBe(false)

      // A build newer than the newest release (a dev build) is not silently downgraded: the `--from` path refuses that
      // too, so the release path must not be the one hole it goes through.
      const ahead = yield* ReleaseSwap.swap({
        target: installed.target,
        store: installed.store,
        platform,
        arch,
        apiUrl: release.apiUrl,
        current: '99.0.0',
        apply: true,
      })
      expect(ahead.applied).toBe(false)
      expect(ahead.version).toBe('99.0.0')
      expect(yield* fs.readFileString(installed.target)).toBe(stub('0.0.1'))

      // Only the release list answered: not `SHA256SUMS`, not an asset.
      expect((yield* Ref.get(release.requests)).map(url => url.replace(release.baseUrl, ''))).toEqual(['/releases', '/releases'])
      expect(yield* fs.exists(path.join(installed.store, 'release.json'))).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a digest that does not match SHA256SUMS refuses, and nothing is swapped', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const installed = yield* installation()
      const release = yield* releaseServer({ sums: `${'b'.repeat(64)}  notre-${hostAsset}` })

      const refused = yield* Effect.flip(
        ReleaseSwap.swap({ target: installed.target, store: installed.store, platform, arch, apiUrl: release.apiUrl, apply: true }),
      )

      expect(refused.message).toContain('SHA256SUMS')
      expect(yield* fs.readFileString(installed.target)).toBe(stub('0.0.1'))
      expect((yield* fs.readDirectory(path.dirname(installed.target))).sort()).toEqual(['notre'])
      // A refused release records nothing, so `--rollback` still has nothing to offer.
      expect(yield* fs.exists(path.join(installed.store, 'release.json'))).toBe(false)
      const rollback = yield* Effect.flip(ReleaseSwap.rollback({ store: installed.store }))
      expect(rollback.message).toContain('nothing')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
