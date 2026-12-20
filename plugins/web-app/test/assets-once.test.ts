import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, FileSystem, Option, Path, Ref } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { loadAssetsFrom, loadWebAssets, type WebAssets } from '../src/assets-source.ts'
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
      assert.strictEqual(after.get('/kept.js')?.gz, before.get('/kept.js')?.gz, 'an unchanged file is not compressed again')
      assert.strictEqual(after.get('/assets/chunk-Ab12.js')?.gz, before.get('/assets/chunk-Ab12.js')?.gz, 'a hashed asset already read is not read again')
      assert.notStrictEqual(after.get('/manifest.json')?.etag, before.get('/manifest.json')?.etag, 'a changed file gets a new validator')
      const manifest = after.get('/manifest.json')?.gz ?? new Uint8Array()
      const text = yield* Effect.promise(() => new Response(new Blob([new Uint8Array(manifest)]).stream().pipeThrough(new DecompressionStream('gzip'))).text())
      assert.strictEqual(text, '{"build":"two"}', 'a changed file serves its new bytes')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  /**
   * An asset that is not gzip means the build produced it wrong, which the person fixes by rebuilding. That is the answer
   * — a 500 naming the rebuild — and never a crash of the request.
   */
  it.effect('an asset the build wrote wrong is a 500 naming the rebuild, not a defect', () =>
    Effect.gen(function* () {
      const assets: WebAssets = new Map([['/assets/app-broken.js', { gz: new TextEncoder().encode('not gzip at all'), etag: 'W/"0"' }]])
      // No `accept-encoding`: the route decompresses the file itself, which is what a corrupt build breaks.
      const served = yield* answer(webAppRoute({ assets: Effect.succeed(Option.some(assets)) }), 'http://127.0.0.1/assets/app-broken.js')
      assert.strictEqual(served.status, 500)
      assert.include(served.body, 'Rebuild the UI')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
