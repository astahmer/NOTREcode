import { Effect, Option, type PlatformError, Schema } from 'effect'
import { type HttpServerError, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { type WebAsset, WebAssetCodec, type WebAssetCoding, type WebAssets, type WebAssetsFailure } from './assets-source.ts'

/**
 * `GET /` and `/assets/*` serve the web UI the server itself built, and `/ui/frame/*` a plugin's own frame. Signing a
 * browser in (`POST /web/*`) is `web-auth`'s route.
 */

export interface WebAppRouteOptions {
  /** The UI's assets, resolved from the loader the server built in its setup (`cachedWebAssets`), never read per request. */
  readonly assets: Effect.Effect<Option.Option<WebAssets>, PlatformError.PlatformError | WebAssetsFailure>
  /**
   * Reads one plugin UI file for a frame route, through `ui.module` (the server's own embedded plugin folders); `null`
   * when the file is not served, so a missing frame is a 404 instead of a 500.
   */
  readonly readUiFile?: (input: { readonly plugin: string; readonly path: string }) => Effect.Effect<PluginUiFile | null, unknown>
}

/** One file a plugin's `ui/` folder serves to a frame: its source and the type the route sends it as. */
interface PluginUiFile {
  readonly source: string
  readonly contentType: 'text/html' | 'text/javascript' | 'text/css'
}

/** The page may only run its own bundle and talk to its own origin; a fragment-delivered code never reaches a `Referer`. */
const pageSecurityHeaders = {
  // `data:` scripts are the plugin UI modules (`docklayout/sources.ts` imports each plugin's own code as a data: module),
  // which a served page has no build step to serve from a path. `default-src` still refuses every other scheme.
  'content-security-policy':
    "default-src 'self'; script-src 'self' data:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
} as const

const noStore = { ...pageSecurityHeaders, 'cache-control': 'no-store' } as const

/**
 * A plugin frame is its own document: an opaque sandbox origin, its own served script, inline styles, no network, and
 * only this served page may embed it. It never inherits the page's policy (which refuses the inline script a frame used
 * to carry), and it never widens the page's own either.
 */
const frameSecurityHeaders = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
} as const

const buildCommand = 'node apps/web/src/build.ts'

const buildPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>NOTREcode web UI</title></head>
<body style="font-family: ui-monospace, monospace; max-width: 40rem; margin: 4rem auto; line-height: 1.5">
<h1>The web UI is not built</h1>
<p>This checkout serves the UI from <code>apps/web/dist</code>, and that directory is missing.</p>
<p>Build it: <code>${buildCommand}</code></p>
<p>A binary carries the UI already: rebuild it with <code>node apps/cli/build.ts</code> if this server is a compiled <code>notre</code>.</p>
</body></html>`

const contentTypes = new Map<string, string>([
  ['html', 'text/html; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'],
  ['mjs', 'text/javascript; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'],
  ['json', 'application/json'],
  ['map', 'application/json'],
  ['webmanifest', 'application/manifest+json'],
  ['txt', 'text/plain; charset=utf-8'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['svg', 'image/svg+xml'],
  ['ico', 'image/x-icon'],
  ['woff', 'font/woff'],
  ['woff2', 'font/woff2'],
  ['ttf', 'font/ttf'],
  ['wasm', 'application/wasm'],
])

const lastSegment = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

const contentTypeOf = (path: string): string =>
  contentTypes.get(
    lastSegment(path)
      .slice(lastSegment(path).lastIndexOf('.') + 1)
      .toLowerCase(),
  ) ?? 'application/octet-stream'

/**
 * The request path, decoded once. `null` when it is not a path this app may serve: a malformed escape, a backslash or a
 * `.`/`..` segment (a traversal a browser-side URL parser would not have normalized, like `/..%2fetc/passwd`).
 */
const servePathOf = (request: HttpServerRequest.HttpServerRequest): string | null => {
  const [raw = '/'] = request.url.split('?')
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return null
  }
  if (!decoded.startsWith('/') || decoded.includes('\\') || decoded.includes('\0')) return null
  if (decoded.split('/').some(segment => segment === '.' || segment === '..')) return null
  return decoded
}

/** The codings of `Accept-Encoding` (`gzip, br;q=0.8`), without the ones it refuses with `q=0`. */
const accepts = (request: HttpServerRequest.HttpServerRequest, coding: WebAssetCoding): boolean =>
  (request.headers['accept-encoding'] ?? '').split(',').some(offer => {
    const [name = '', ...parameters] = offer.split(';').map(part => part.trim().toLowerCase())
    return name === coding && !parameters.some(parameter => /^q=0(?:\.0*)?$/u.test(parameter))
  })

interface Answer {
  readonly status: number
  readonly body: Uint8Array
  readonly contentType: string
  readonly headers: Readonly<Record<string, string>>
}

/** A `HEAD` answers the headers of the `GET` with no body, so a cache or a probe sees the same metadata. */
const respond = (request: HttpServerRequest.HttpServerRequest, answer: Answer): HttpServerResponse.HttpServerResponse =>
  request.method === 'HEAD'
    ? HttpServerResponse.empty({
        status: answer.status,
        headers: { ...answer.headers, 'content-type': answer.contentType, 'content-length': String(answer.body.byteLength) },
      })
    : HttpServerResponse.uint8Array(answer.body, {
        status: answer.status,
        headers: { ...answer.headers, 'content-type': answer.contentType },
      })

const json = (status: number, body: Schema.Json): HttpServerResponse.HttpServerResponse => HttpServerResponse.jsonUnsafe(body, { status, headers: noStore })

const notFound = () => json(404, { error: 'no such page', hint: 'Open / for the web UI; only the built files are served.' })

const missingBuild = () => HttpServerResponse.text(buildPage, { status: 503, contentType: 'text/html; charset=utf-8', headers: noStore })

const framePrefix = '/ui/frame/'

/** `/ui/frame/<plugin>/<path under ui/>`, decoded once by `servePathOf`; `null` for any other shape. */
const framePathOf = (path: string): { readonly plugin: string; readonly file: string } | null => {
  if (!path.startsWith(framePrefix)) return null
  const rest = path.slice(framePrefix.length)
  const slash = rest.indexOf('/')
  if (slash <= 0 || slash === rest.length - 1) return null
  return { plugin: rest.slice(0, slash), file: rest.slice(slash + 1) }
}

/** A plugin's own frame document, from its `ui/` folder: `ui.module` validates the plugin and the path. */
const serveFrame = (
  request: HttpServerRequest.HttpServerRequest,
  frame: { readonly plugin: string; readonly file: string },
  readUiFile: NonNullable<WebAppRouteOptions['readUiFile']>,
) =>
  Effect.gen(function* () {
    const file = yield* readUiFile({ plugin: frame.plugin, path: `ui/${frame.file}` })

    if (file === null) return notFound()
    return respond(request, {
      status: 200,
      body: new TextEncoder().encode(file.source),
      contentType: file.contentType,
      headers: frameSecurityHeaders,
    })
  }).pipe(
    // The reader is the kernel's (`ui.module`, its own error channel): a file it cannot answer for is that frame's 500,
    // and the request still gets an answer that names the plugin.
    Effect.catch(error =>
      Effect.succeed(
        json(500, {
          error: `the UI file ui/${frame.file} of ${frame.plugin} could not be read: ${String(error)}`,
          hint: `Open / for the page. If this is your plugin, check that its ui/${frame.file} is in the build, then restart.`,
        }),
      ),
    ),
  )

/** The served page carries the marker the app reads instead of the Vite dev meta tags. */
const markServed = (html: string): string => {
  const meta = '<meta name="notrecode-served" content="1">'
  return html.includes('<head>') ? html.replace('<head>', `<head>${meta}`) : `${meta}${html}`
}

const serveIndex = Effect.fn('index serve')(function* (request: HttpServerRequest.HttpServerRequest, asset: WebAsset) {
  const html = new TextEncoder().encode(markServed(new TextDecoder().decode(yield* WebAssetCodec.decoded('/index.html', asset))))
  // Never cached, so every open of the page downloads it: a few kilobytes that gzip cuts to a third in well under a millisecond.
  const gzipped = accepts(request, 'gzip')

  return respond(request, {
    status: 200,
    body: gzipped ? yield* WebAssetCodec.gzip('/index.html', html) : html,
    contentType: 'text/html; charset=utf-8',
    headers: gzipped ? { ...noStore, 'content-encoding': 'gzip', vary: 'accept-encoding' } : { ...noStore, vary: 'accept-encoding' },
  })
})

/** `If-None-Match` lists one or more validators (RFC 9110 §13.1.2): any of them naming this file's is a match. */
const matchesEtag = (request: HttpServerRequest.HttpServerRequest, etag: string): boolean =>
  (request.headers['if-none-match'] ?? '').split(',').some(tag => tag.trim() === etag)

const serveAsset = Effect.fn('asset serve')(function* (request: HttpServerRequest.HttpServerRequest, path: string, asset: WebAsset) {
  // Everything under /assets/ is content-addressed by Vite (a hash in the name): it can be cached forever. The rest (the
  // view tables, the manifest, the worker, the icons) keeps its name across builds, so the browser revalidates it and an
  // unchanged file costs a 304 instead of its bytes.
  const cacheControl = path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
  // One weak validator for every coding: brotli, gzip and the decoded bytes are the same file.
  const cachedHeaders = { ...pageSecurityHeaders, 'cache-control': cacheControl, etag: asset.etag, vary: 'accept-encoding' }
  if (matchesEtag(request, asset.etag)) return HttpServerResponse.empty({ status: 304, headers: cachedHeaders })
  const send = (body: Uint8Array, coding?: WebAssetCoding) =>
    respond(request, {
      status: 200,
      body,
      contentType: contentTypeOf(path),
      headers: coding === undefined ? cachedHeaders : { ...cachedHeaders, 'content-encoding': coding },
    })
  if (accepts(request, asset.coding)) return send(asset.bytes, asset.coding)
  if (accepts(request, 'gzip')) return send(yield* asset.gzip, 'gzip')

  return send(yield* WebAssetCodec.decoded(path, asset))
})

const serve = Effect.fn('web-app serve')(function* (
  options: WebAppRouteOptions,
): Effect.fn.Return<
  HttpServerResponse.HttpServerResponse,
  HttpServerError.HttpServerError | PlatformError.PlatformError | WebAssetsFailure,
  HttpServerRequest.HttpServerRequest
> {
  const request = yield* HttpServerRequest.HttpServerRequest
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return json(405, { error: `${request.method} is not served here`, hint: 'GET the page; it signs in through its own requests.' })
  const path = servePathOf(request)
  if (path === null) return notFound()
  const frame = framePathOf(path)
  if (frame !== null) {
    const readUiFile = options.readUiFile
    return readUiFile === undefined ? notFound() : yield* serveFrame(request, frame, readUiFile)
  }
  const assets = yield* options.assets
  if (Option.isNone(assets)) return missingBuild()
  // `/join` is the page too: an outsider types the in-person code a sharer shows there (web-auth's join screen).
  const page = path === '/' || path === '/join'
  const file = assets.value.get(page ? '/index.html' : path)
  if (file !== undefined) {
    const found = yield* file
    return yield* page || path === '/index.html' ? serveIndex(request, found) : serveAsset(request, path, found)
  }

  // The page is `/` alone: the app keeps its state in the fragment and the query, so it has no client-routed paths to
  // fall back for. A path that names no built file is a typo, and saying so (404) is the only answer that helps.
  return notFound()
})

export const webAppRoute = (
  options: WebAppRouteOptions,
): Effect.Effect<HttpServerResponse.HttpServerResponse, HttpServerError.HttpServerError | PlatformError.PlatformError, HttpServerRequest.HttpServerRequest> =>
  serve(options).pipe(
    // A file the build wrote wrong is the person's to fix, and the message names how: rebuilding is one command, not a
    // broken page or a crashed request.
    Effect.catchTag('WebAssetsFailure', failure => Effect.succeed(json(500, { error: failure.message, hint: failure.hint }))),
    Effect.withSpan('web app serve'),
  )
