import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Effect, FileSystem, Logger, Option, Path } from 'effect'
import { Base64 } from 'effect/encoding'
import { HttpClient, HttpClientRequest, HttpServer } from 'effect/http'
import { embeddedWebAssets, loadAssetsFrom, type WebAssets } from '../src/assets-source.ts'
import { pageFrameDocument } from '@notrecode/runtime-contracts/page-frame-document'
import { PageFrame } from '@notrecode/runtime-contracts/page-frame'
import { webAppRoute } from '../src/route.ts'

const indexHtml =
  '<!doctype html><html><head><meta charset="utf-8"><title>notrecode</title></head><body><div id="root"></div><script type="module" src="/assets/index-abc123.js"></script></body></html>'
const bundleJs = 'console.log("served from the server")\n'

const tempDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped()
})

/** A built `apps/web/dist` stand-in: the files a Vite build leaves. */
const builtDist = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* tempDirectory
  yield* fs.makeDirectory(path.join(directory, 'assets'), { recursive: true })
  yield* fs.writeFileString(path.join(directory, 'index.html'), indexHtml)
  yield* fs.writeFileString(path.join(directory, 'assets', 'index-abc123.js'), bundleJs)
  yield* fs.writeFileString(path.join(directory, 'sw.js'), 'self.addEventListener("install", () => self.skipWaiting())\n')

  return directory
})

interface Served {
  readonly url: string
  readonly client: HttpClient.HttpClient
}

/** The plugin UI files the frame route serves: a sandboxed page and the script beside it. */
const pluginUiFiles = new Map<string, { readonly source: string; readonly contentType: 'text/html' | 'text/javascript' | 'text/css' }>([
  [
    'agent-mail/messages.html',
    { source: '<!doctype html><html><body><ol id="mail"></ol><script src="messages.js"></script></body></html>', contentType: 'text/html' },
  ],
  ['agent-mail/messages.js', { source: 'document.getElementById("mail").replaceChildren("No messages.")\n', contentType: 'text/javascript' }],
])

const readUiFile = (input: { readonly plugin: string; readonly path: string }) => {
  const file = pluginUiFiles.get(`${input.plugin}/${input.path.slice('ui/'.length)}`)
  return file === undefined ? Effect.succeed(null) : Effect.succeed(file)
}

const serving = (
  options: { readonly dist?: string; readonly assets?: WebAssets },
  readUiFile?: (input: {
    readonly plugin: string
    readonly path: string
  }) => Effect.Effect<{ readonly source: string; readonly contentType: 'text/html' | 'text/javascript' | 'text/css' } | null, unknown>,
) =>
  Effect.gen(function* () {
    const assets = options.dist === undefined ? Option.fromUndefinedOr(options.assets) : yield* loadAssetsFrom(options.dist)
    const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    const routeOptions = { assets: Effect.succeed(assets) }
    yield* server.serve(webAppRoute(readUiFile === undefined ? routeOptions : Object.assign(routeOptions, { readUiFile })))
    const client = yield* HttpClient.HttpClient

    return { url: HttpServer.formatAddress(server.address), client } satisfies Served
  })

const answer = (client: HttpClient.HttpClient, request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    const response = yield* client.execute(request)
    const body = yield* response.text

    return { status: response.status, headers: response.headers, body }
  })

const raw = (client: HttpClient.HttpClient, request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    const response = yield* client.execute(request)
    const bytes = new Uint8Array(yield* response.arrayBuffer)

    return { status: response.status, headers: response.headers, bytes }
  })

const decode = (bytes: Uint8Array, format: 'brotli' | 'gzip') =>
  Effect.promise(() => new Response(new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream(format))).text())

/** The map a binary carries: each file in brotli, as `apps/cli/build.ts` embeds it. */
const embedded = Effect.gen(function* () {
  const compressed = yield* Effect.promise(() => new Response(new Blob([bundleJs]).stream().pipeThrough(new CompressionStream('brotli'))).arrayBuffer())

  return embeddedWebAssets({ '/assets/index-abc123.js': Base64.encode(new Uint8Array(compressed)) })
})

const scenario = (
  title: string,
  options: {
    readonly built?: boolean
    readonly readUiFile?: (input: {
      readonly plugin: string
      readonly path: string
    }) => Effect.Effect<{ readonly source: string; readonly contentType: 'text/html' | 'text/javascript' | 'text/css' } | null, unknown>
  },
  body: (served: Served) => Effect.Effect<void, unknown>,
) =>
  it.effect(title, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dist = options.built === false ? undefined : yield* builtDist
        const served = yield* serving(dist === undefined ? {} : { dist }, options.readUiFile)
        yield* body(served)
      }),
    ).pipe(Effect.provide([NodeServices.layer, NodeHttpClient.layerNodeHttp])),
  )

describe('web app route', () => {
  scenario('GET / serves the built page with the served marker, a strict CSP and no-store', {}, ({ client, url }) =>
    Effect.gen(function* () {
      const page = yield* answer(client, HttpClientRequest.get(`${url}/`))
      assert.strictEqual(page.status, 200)
      assert.include(page.body, '<meta name="notrecode-served" content="1">')
      assert.include(page.body, '<script type="module" src="/assets/index-abc123.js">', 'the page is the server build, unchanged')
      assert.strictEqual(page.headers['cache-control'], 'no-store')
      assert.isUndefined(page.headers['connection-allowlist'])
      const csp = page.headers['content-security-policy'] ?? ''
      assert.include(csp, "default-src 'self'")
      assert.include(csp, "script-src 'self' data: 'wasm-unsafe-eval';", 'a plugin UI module arrives as a data: module and may carry WebAssembly')
      assert.include(csp, "connect-src 'self'")
      assert.include(csp, "frame-ancestors 'none'")
      assert.strictEqual(page.headers['referrer-policy'], 'no-referrer')
      assert.strictEqual(page.headers['x-content-type-options'], 'nosniff')

      // No client-routed paths exist (the app keeps its state in the fragment and the query), so a path nobody built is
      // a typo: a 404 with the address that works, never the page with a 200.
      const typo = yield* answer(client, HttpClientRequest.get(`${url}/nope`))
      assert.strictEqual(typo.status, 404)
      assert.include(typo.body, 'Open / for the web UI')
      const threadPath = yield* answer(client, HttpClientRequest.get(`${url}/threads/abc`))
      assert.strictEqual(threadPath.status, 404, 'a path no file backs is not the app')

      // `/join` is the one other page: an outsider types the in-person code there, and the page shows the join screen.
      const join = yield* answer(client, HttpClientRequest.get(`${url}/join`))
      assert.strictEqual(join.status, 200)
      assert.include(join.body, '<meta name="notrecode-served" content="1">')
      assert.strictEqual(join.headers['cache-control'], 'no-store')

      const head = yield* answer(client, HttpClientRequest.head(`${url}/`))
      assert.strictEqual(head.status, 200)
      assert.strictEqual(head.body, '', 'HEAD answers the headers with no body')

      const missing = yield* answer(client, HttpClientRequest.get(`${url}/assets/missing.js`))
      assert.strictEqual(missing.status, 404)
    }),
  )

  scenario('a built asset ships gzip and an immutable cache, and the page never caches', {}, ({ client, url }) =>
    Effect.gen(function* () {
      const plain = yield* answer(client, HttpClientRequest.get(`${url}/assets/index-abc123.js`))
      assert.strictEqual(plain.status, 200)
      assert.include(plain.body, 'served from the server')
      assert.include(plain.headers['content-type'] ?? '', 'text/javascript')
      assert.strictEqual(plain.headers['content-encoding'], undefined, 'no Accept-Encoding means the bytes are already decoded')

      const gzipped = yield* raw(client, HttpClientRequest.get(`${url}/assets/index-abc123.js`).pipe(HttpClientRequest.setHeader('accept-encoding', 'gzip')))
      assert.strictEqual(gzipped.status, 200)
      assert.strictEqual(gzipped.headers['content-encoding'], 'gzip')
      assert.strictEqual(gzipped.headers['cache-control'], 'public, max-age=31536000, immutable')
      assert.strictEqual(gzipped.headers['vary'], 'accept-encoding')
      assert.strictEqual(gzipped.bytes[0], 0x1f, 'the body starts with the gzip magic number')
      assert.strictEqual(gzipped.bytes[1], 0x8b)
      assert.include(yield* decode(gzipped.bytes, 'gzip'), 'served from the server')
    }),
  )

  it.effect('a file a binary carries goes out in the smallest coding the client takes: brotli, else gzip, else as it is', () =>
    Effect.gen(function* () {
      const { client, url } = yield* serving({ assets: yield* embedded })
      const ask = (offer?: string) => {
        const request = HttpClientRequest.get(`${url}/assets/index-abc123.js`)
        return raw(client, offer === undefined ? request : HttpClientRequest.setHeader(request, 'accept-encoding', offer))
      }
      const https = yield* ask('gzip, deflate, br, zstd')
      assert.strictEqual(https.headers['content-encoding'], 'br')
      assert.strictEqual(yield* decode(https.bytes, 'brotli'), bundleJs)

      // A browser on a plain HTTP address (a phone on the local network) offers no brotli.
      const http = yield* ask('gzip, deflate')
      assert.strictEqual(http.headers['content-encoding'], 'gzip')
      assert.strictEqual(yield* decode(http.bytes, 'gzip'), bundleJs)
      assert.strictEqual(http.headers['etag'], https.headers['etag'], 'one validator for the one file')

      const refused = yield* ask('br;q=0, gzip;q=0')
      assert.strictEqual(refused.headers['content-encoding'], undefined, 'a coding offered with q=0 is refused')
      assert.strictEqual(new TextDecoder().decode(refused.bytes), bundleJs)
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeHttpClient.layerNodeHttp])),
  )

  scenario('the page itself, downloaded on every open, goes out in gzip', {}, ({ client, url }) =>
    Effect.gen(function* () {
      const page = yield* raw(client, HttpClientRequest.get(`${url}/`).pipe(HttpClientRequest.setHeader('accept-encoding', 'gzip, br')))
      assert.strictEqual(page.headers['content-encoding'], 'gzip')
      assert.strictEqual(page.headers['cache-control'], 'no-store')
      assert.include(yield* decode(page.bytes, 'gzip'), '<meta name="notrecode-served" content="1">')
    }),
  )

  scenario('a file without a hash in its name revalidates to a 304 instead of downloading again', {}, ({ client, url }) =>
    Effect.gen(function* () {
      const first = yield* answer(client, HttpClientRequest.get(`${url}/sw.js`))
      assert.strictEqual(first.status, 200)
      assert.strictEqual(first.headers['cache-control'], 'no-cache')
      const etag = first.headers['etag']
      assert.match(etag ?? '', /^W\/"[0-9a-f]{16,}"$/u, 'a validator the browser sends back')

      const again = yield* answer(client, HttpClientRequest.get(`${url}/sw.js`).pipe(HttpClientRequest.setHeader('if-none-match', etag ?? '')))
      assert.strictEqual(again.status, 304)
      assert.strictEqual(again.body, '')
      assert.strictEqual(again.headers['etag'], etag)

      const stale = yield* answer(client, HttpClientRequest.get(`${url}/sw.js`).pipe(HttpClientRequest.setHeader('if-none-match', 'W/"0000000000000000"')))
      assert.strictEqual(stale.status, 200, 'another version gets the file')
      assert.include(stale.body, 'skipWaiting')
    }),
  )

  scenario('a traversal in the path is a 404, never a file outside dist', {}, ({ client, url }) =>
    Effect.gen(function* () {
      const traversal = yield* answer(client, HttpClientRequest.get(`${url}/..%2f..%2fetc/passwd`))
      assert.strictEqual(traversal.status, 404)
      assert.notInclude(traversal.body, 'root:')
      const encodedDot = yield* answer(client, HttpClientRequest.get(`${url}/assets/%2e%2e%2findex.html`))
      assert.strictEqual(encodedDot.status, 404)
    }),
  )

  scenario('a plugin frame is served from its own route with a narrow policy, never the page CSP', { readUiFile }, ({ client, url }) =>
    Effect.gen(function* () {
      const frame = yield* answer(client, HttpClientRequest.get(`${url}/ui/frame/agent-mail/messages.html`))
      assert.strictEqual(frame.status, 200)
      assert.include(frame.headers['content-type'] ?? '', 'text/html')
      assert.strictEqual(frame.headers['cache-control'], 'no-store')
      assert.strictEqual(frame.headers['x-content-type-options'], 'nosniff')
      assert.strictEqual(frame.headers['referrer-policy'], 'no-referrer')
      assert.isUndefined(frame.headers['connection-allowlist'])
      const csp = frame.headers['content-security-policy'] ?? ''
      assert.include(csp, "default-src 'none'")
      assert.include(csp, "script-src 'self'", 'the frame script is a served file, same origin')
      assert.include(csp, "style-src 'unsafe-inline'", 'the frame ships its own inline styles')
      assert.include(csp, "connect-src 'none'", 'the frame talks to the page, never the network')
      assert.include(csp, "frame-ancestors 'self'", 'only this served page embeds it')
      const scriptSrc = /script-src ([^;]+)/u.exec(csp)?.[1] ?? ''
      assert.notInclude(scriptSrc, 'data:', 'the page policy does not leak into the frame script')
      assert.notInclude(scriptSrc, 'unsafe-inline', 'no inline script is allowed')

      const script = yield* answer(client, HttpClientRequest.get(`${url}/ui/frame/agent-mail/messages.js`))
      assert.strictEqual(script.status, 200)
      assert.include(script.headers['content-type'] ?? '', 'text/javascript')
      assert.include(script.body, 'No messages.')

      const missing = yield* answer(client, HttpClientRequest.get(`${url}/ui/frame/agent-mail/missing.html`))
      assert.strictEqual(missing.status, 404, 'an unknown UI file is a 404, not a 500')

      const traversal = yield* answer(client, HttpClientRequest.get(`${url}/ui/frame/agent-mail/..%2f..%2fetc/passwd`))
      assert.strictEqual(traversal.status, 404)
      assert.notInclude(traversal.body, 'root:')
    }),
  )

  scenario('the frame of an agent-made page runs inline scripts on an opaque origin, with no network', {}, ({ client, url }) =>
    Effect.gen(function* () {
      const frame = yield* answer(client, HttpClientRequest.get(`${url}${PageFrame.path}`))
      assert.strictEqual(frame.status, 200)
      assert.include(frame.headers['content-type'] ?? '', 'text/html')
      assert.strictEqual(frame.headers['cache-control'], 'no-store')
      assert.strictEqual(frame.headers['connection-allowlist'], '()')
      const directives = (frame.headers['content-security-policy'] ?? '').split('; ')
      for (const directive of [
        'sandbox allow-scripts',
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "connect-src 'none'",
        "frame-ancestors 'self'",
        "require-trusted-types-for 'script'",
        'trusted-types default',
      ])
        assert.include(directives, directive)
      assert.strictEqual(frame.body, pageFrameDocument)
    }),
  )

  scenario('a plugin frame without the UI reader answers 404', {}, ({ client, url }) =>
    Effect.gen(function* () {
      const frame = yield* answer(client, HttpClientRequest.get(`${url}/ui/frame/agent-mail/messages.html`))
      assert.strictEqual(frame.status, 404)
    }),
  )

  scenario('a checkout with no dist answers 503 with the build command', { built: false }, ({ client, url }) =>
    Effect.gen(function* () {
      const page = yield* answer(client, HttpClientRequest.get(`${url}/`))
      assert.strictEqual(page.status, 503)
      assert.include(page.body, 'node apps/web/src/build.ts')
      assert.strictEqual(page.headers['cache-control'], 'no-store')
    }),
  )

  it.effect('a page that says its code did not arrive leaves one line with the count, and any other request leaves none', () => {
    const lines: Array<string> = []
    const logger = Logger.make<unknown, void>(options => void lines.push([options.message].flat().map(String).join(' ')))
    return Effect.gen(function* () {
      const { client, url } = yield* serving({ dist: yield* builtDist })
      for (const path of ['/', '/?code-missed=0', '/?code-missed=many', '/assets/index-abc123.js?code-missed=2'])
        yield* answer(client, HttpClientRequest.get(`${url}${path}`))
      assert.deepStrictEqual(lines, [])
      const told = yield* answer(client, HttpClientRequest.head(`${url}/?code-missed=3`))
      assert.strictEqual(told.status, 200)
      assert.deepStrictEqual(lines, ['page code did not arrive: 3 load(s) of one page, told at 1970-01-01T00:00:00.000Z'])
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeHttpClient.layerNodeHttp, Logger.layer([logger], { mergeWithExisting: false })]))
  })
})
