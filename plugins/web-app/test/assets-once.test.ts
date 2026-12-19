import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, FileSystem, Option, Path, Ref } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { loadWebAssets, type WebAssets } from '../src/assets-source.ts'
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
