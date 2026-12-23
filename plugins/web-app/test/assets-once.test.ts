import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, FileSystem, Option, Path, Ref } from 'effect'
import { Base64 } from 'effect/encoding'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { embeddedWebAssets, loadAssetsFrom, loadWebAssets, readAhead, type WebAssets } from '../src/assets-source.ts'
import { webAppRoute } from '../src/route.ts'

/** A FileSystem that answers as the real one does and counts how often the build is looked for, so "read once" shows. */
const counting = Effect.gen(function* () {
  const reads = yield* Ref.make(0)
  const real = yield* FileSystem.FileSystem

  const counted: FileSystem.FileSystem = {
    ...real,
    exists: path =>
      Effect.andThen(
        Ref.update(reads, count => count + 1),
        real.exists(path),
      ),
  }
  return { counted, reads }
})

/** The served answer as a browser reads it: its status and its body. */
const answer = (route: Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, HttpServerRequest.HttpServerRequest>, url: string) =>
  Effect.gen(function* () {
    const request = HttpServerRequest.fromWeb(new Request(url))
    const response = yield* route.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request))
    const body = yield* Effect.promise(() => HttpServerResponse.toWeb(response).text())

    return { status: response.status, body }
  })

/** One file of a read build, as the route asks for it. */
const fileOf = (assets: WebAssets, path: string) => Effect.suspend(() => assets.get(path) ?? Effect.die(new Error(`the build has no ${path}`)))

describe('web app assets', () => {
  /**
   * The build never changes under a running server, and a request must not read the disk again: one loader owns the read,
   * built where the server is built. Two requests arriving together share the first read instead of racing two.
   */
  it.effect('a loader built once reads the build once, also when two callers arrive together', () =>
    Effect.gen(function* () {
      const { counted, reads } = yield* counting
      const loader = yield* loadWebAssets.pipe(Effect.provideService(FileSystem.FileSystem, counted))
      const [first, second] = yield* Effect.all([loader, loader], { concurrency: 'unbounded' })
      assert.strictEqual(yield* Ref.get(reads), 1, 'the build is looked for once, not once per caller')
      assert.strictEqual(Option.isNone(first), Option.isNone(second), 'both callers read the same answer')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  /**
   * A process that must not read the shared `apps/web/dist` (another build empties and rewrites it while this one reads)
   * serves the build it made with `--out-dir`: `NOTRECODE_WEB_DIST` names it, and the loader reads that directory instead.
   */
  it.effect('NOTRECODE_WEB_DIST serves the build in the directory it names', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const outDir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-dist-' })
      yield* fs.makeDirectory(path.join(outDir, 'assets'))
      yield* fs.writeFileString(path.join(outDir, 'index.html'), '<!doctype html><title>private build</title>')
      yield* fs.writeFileString(path.join(outDir, 'assets', 'app.js'), 'export {}')
      const loader = yield* loadWebAssets
      const assets = yield* loader.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { NOTRECODE_WEB_DIST: outDir } })))
      assert.isTrue(Option.isSome(assets), 'the named build is found')
      assert.deepStrictEqual([...Option.getOrThrow(assets).keys()].toSorted(), ['/assets/app.js', '/index.html'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  /**
   * `notre serve --hot` makes a new generation, so a new read, on every save: compressing all of a 47 MB build again held
   * the first request after it (the page's manifest) for 1.3–2.6 s. A file whose bytes did not change keeps its gzip.
   */
  it.effect('a read of a rebuilt build compresses only the files whose bytes changed and never reopens a hashed asset', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const outDir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-dist-' })
      yield* fs.makeDirectory(path.join(outDir, 'assets'))
      yield* fs.writeFileString(path.join(outDir, 'kept.js'), 'export const kept = 1')
      yield* fs.writeFileString(path.join(outDir, 'assets', 'chunk-Ab12.js'), 'export const chunk = 1')
      yield* fs.writeFileString(path.join(outDir, 'manifest.json'), '{"build":"one"}')
      const before = Option.getOrThrow(yield* loadAssetsFrom(outDir))
      yield* fs.writeFileString(path.join(outDir, 'kept.js'), 'export const kept = 1')
      // A hashed name is its content: the read never opens it again (bytes that differ here only show it was not read).
      yield* fs.writeFileString(path.join(outDir, 'assets', 'chunk-Ab12.js'), 'export const chunk = 2')
      yield* fs.writeFileString(path.join(outDir, 'manifest.json'), '{"build":"two"}')
      const after = Option.getOrThrow(yield* loadAssetsFrom(outDir))
      const [kept, chunk, changed] = yield* Effect.forEach(['/kept.js', '/assets/chunk-Ab12.js', '/manifest.json'] as const, file =>
        Effect.all({ before: fileOf(before, file), after: fileOf(after, file) }),
      )
      assert.strictEqual(kept?.after.bytes, kept?.before.bytes, 'an unchanged file is not compressed again')
      assert.strictEqual(chunk?.after.bytes, chunk?.before.bytes, 'a hashed asset already read is not read again')
      assert.notStrictEqual(changed?.after.etag, changed?.before.etag, 'a changed file gets a new validator')
      const manifest = changed?.after.bytes ?? new Uint8Array()
      const text = yield* Effect.promise(() => new Response(new Blob([new Uint8Array(manifest)]).stream().pipeThrough(new DecompressionStream('gzip'))).text())
      assert.strictEqual(text, '{"build":"two"}', 'a changed file serves its new bytes')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  /** The first page after a start waited 1.3 to 2.5 s for the whole build to be compressed (`notre serve --pinned`). */
  it.effect('a build read ahead is not read again by the first request, and one that is not there yet is still found', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const outDir = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-dist-' }), 'dist')
      const config = ConfigProvider.fromEnv({ env: { NOTRECODE_WEB_DIST: outDir } })
      yield* Effect.gen(function* () {
        const loader = yield* loadWebAssets
        yield* readAhead()
        yield* fs.makeDirectory(path.join(outDir, 'assets'), { recursive: true })
        const chunk = path.join(outDir, 'assets', 'chunk-Ab12.js')
        yield* fs.writeFileString(chunk, 'export const chunk = 1')
        yield* readAhead()
        // A hashed name is its content: other bytes under it only show whether the request opened the file again.
        yield* fs.writeFileString(chunk, 'export const chunk = 2')
        const { bytes } = yield* fileOf(Option.getOrThrow(yield* loader), '/assets/chunk-Ab12.js')
        const text = yield* Effect.promise(() => new Response(new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream('gzip'))).text())
        assert.strictEqual(text, 'export const chunk = 1')
      }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, config))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  /**
   * A hot build deletes the chunks its last builds no longer hold, also while a new server reads the directory for the
   * first time. Planted fault: without the `NotFound` case the whole read fails, and the loader keeps that failure.
   */
  it.effect('a hashed asset deleted while the build is read is left out, and a page file that is gone still fails the read', () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const outDir = yield* real.makeTempDirectoryScoped({ prefix: 'notrecode-web-dist-' })
      yield* real.makeDirectory(path.join(outDir, 'assets'))
      yield* real.writeFileString(path.join(outDir, 'index.html'), '<!doctype html>')
      yield* real.writeFileString(path.join(outDir, 'assets', 'kept-Ab12.js'), 'export {}')
      yield* real.writeFileString(path.join(outDir, 'assets', 'old-Cd34.js'), 'export {}')
      yield* real.writeFileString(path.join(outDir, '.asset-builds.json'), '{}')
      /** The real file system, on which `gone` is deleted just after its directory was listed. */
      const deleting = (gone: string): FileSystem.FileSystem => ({
        ...real,
        stat: file => (file === gone ? Effect.andThen(real.remove(file, { force: true }), real.stat(file)) : real.stat(file)),
      })
      const readWhile = (gone: string) => loadAssetsFrom(outDir).pipe(Effect.provideService(FileSystem.FileSystem, deleting(gone)))
      const assets = yield* readWhile(path.join(outDir, 'assets', 'old-Cd34.js'))
      assert.deepStrictEqual([...Option.getOrThrow(assets).keys()].toSorted(), ['/assets/kept-Ab12.js', '/index.html'])
      const failure = yield* Effect.flip(readWhile(path.join(outDir, 'index.html')))
      assert.strictEqual(failure._tag, 'PlatformError')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  /**
   * A binary carries the whole build as base64: a request decodes the file it asks for and no other. The second file is
   * not base64, so a map decoded whole answers 500 for both. Planted fault: decode every entry in `embeddedWebAssets`.
   */
  it.effect('a request decodes the embedded file it asks for and no other, once', () =>
    Effect.gen(function* () {
      const stream = new Blob(['export {}']).stream().pipeThrough(new CompressionStream('brotli'))
      const brotli = new Uint8Array(yield* Effect.promise(() => new Response(stream).arrayBuffer()))
      const assets = embeddedWebAssets({ '/assets/app.js': Base64.encode(brotli), '/assets/other.js': '*' })
      const route = webAppRoute({ assets: Effect.succeed(Option.some(assets)) })
      assert.deepStrictEqual(yield* answer(route, 'http://127.0.0.1/assets/app.js'), { status: 200, body: 'export {}' })
      const other = yield* answer(route, 'http://127.0.0.1/assets/other.js')
      assert.strictEqual(other.status, 500)
      assert.include(other.body, '/assets/other.js is not base64')
      assert.strictEqual(yield* fileOf(assets, '/assets/app.js'), yield* fileOf(assets, '/assets/app.js'), 'a decoded file is kept')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  /**
   * An asset that is not brotli means the build produced it wrong, which the person fixes by rebuilding. That is the answer
   * — a 500 naming the rebuild — and never a crash of the request.
   */
  it.effect('an asset the build wrote wrong is a 500 naming the rebuild, not a defect', () =>
    Effect.gen(function* () {
      const assets = embeddedWebAssets({ '/assets/app-broken.js': Base64.encode('not brotli at all') })
      // No `accept-encoding`: the route decompresses the file itself, which is what a corrupt build breaks.
      const served = yield* answer(webAppRoute({ assets: Effect.succeed(Option.some(assets)) }), 'http://127.0.0.1/assets/app-broken.js')
      assert.strictEqual(served.status, 500)
      assert.include(served.body, 'Rebuild the UI')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
