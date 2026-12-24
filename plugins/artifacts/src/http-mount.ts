import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import type { HttpMount, MountedRoute } from '@notrecode/transport/http-mount'
import { Effect } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { artifactsOpen } from './contracts.ts'
import { sniffMediaType } from './sniff.ts'

/** The token is the credential: whoever holds a fresh read handle may read that one artifact, nothing else. */
const handleInvocation = { participant: { id: 'artifact-handle', kind: 'service' as const }, scope: {}, correlationId: 'artifact-handle' }

/** The refusal each failure the route knows answers with, by error tag; any other tag is an internal error. */
interface Refusals {
  readonly [tag: string]: { readonly status: number; readonly error: string }
}

const refusals: Refusals = {
  ArtifactHandleInvalid: { status: 403, error: 'the read handle expired or is for another artifact; call artifacts.get for a fresh one' },
  ArtifactNotFound: { status: 404, error: 'no such artifact; it was removed or pruned (artifacts.list shows what is stored)' },
  ResolutionError: { status: 404, error: 'the artifacts plugin is not loaded; enable plugins.builtin.artifacts' },
}

/** Types a browser may render inline; anything else downloads, so a stored HTML or SVG file never runs on this origin. */
const inlineTypes: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain'])

/**
 * `Content-Disposition` for a stored name: a header carries ASCII, so any other character is `_` in the plain form and
 * the whole name goes in `filename*` (RFC 6266), which every browser reads first.
 */
const disposition = (kind: 'inline' | 'attachment', name: string) => {
  const plain = name.replace(/[^\x20-\x7e]|["\\]/gu, '_')
  const encoded = encodeURIComponent(name.toWellFormed()).replace(/['()*]/gu, each => `%${each.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${kind}; filename="${plain}"${plain === name ? '' : `; filename*=UTF-8''${encoded}`}`
}

/** A single `bytes=N-M`, `N-` or `-N`, clamped to the body; anything malformed or unsatisfiable is refused, never guessed. */
const parseRange = (header: string | undefined, size: number): { readonly start: number; readonly end: number } | 'unsatisfiable' | undefined => {
  if (header === undefined) return undefined
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (match === null) return 'unsatisfiable'
  const [, from = '', to = ''] = match
  if (from === '' && to === '') return 'unsatisfiable'
  const count = (digits: string) => {
    const value = Number(digits)
    return Number.isSafeInteger(value) ? value : undefined
  }
  if (from === '') {
    const suffix = count(to)
    if (suffix === undefined || suffix === 0 || size === 0) return 'unsatisfiable'
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = count(from)
  const end = to === '' ? size - 1 : count(to)
  if (start === undefined || end === undefined || start >= size || end < start) return 'unsatisfiable'
  return { start, end: Math.min(end, size - 1) }
}

/**
 * `GET /artifacts/<id>?token=<token>`: the bytes a read handle from `artifacts.get` grants (an `<img src>` in the web
 * app, a link an agent hands over). `&download=1` saves them whatever their type, and `&name=` under the name one
 * delivery gave them, since the store keeps the first name its bytes came with. A verified video answers `Range` with a
 * 206 slice, so a browser can seek without downloading the whole file. `&size=preview` asks for the smaller copy a page
 * draws first.
 */
const artifactsRoute = (options: { readonly kernel: KernelShape; readonly prefix: string }): MountedRoute => ({
  prefix: options.prefix,
  app: Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method !== 'GET') return HttpServerResponse.jsonUnsafe({ error: 'GET only' }, { status: 405 })
    const [pathname = '', query = ''] = request.url.split('?')
    const id = decodeURIComponent(pathname.slice(options.prefix.length))
    const params = new URLSearchParams(query)
    const token = params.get('token') ?? ''
    const size = params.get('size') === 'preview' ? { size: 'preview' as const } : {}
    const download = params.get('download') === '1'
    const given = params.get('name') ?? ''
    if (id === '' || token === '')
      return HttpServerResponse.jsonUnsafe({ error: `GET ${options.prefix}<id>?token=<token> from artifacts.get` }, { status: 400 })
    return yield* options.kernel.invoke(artifactsOpen, { id, token, ...size }).pipe(
      Effect.map(opened => {
        // The video type the bytes prove, never a declared one: an artifact stored before video was sniffed can carry a
        // self-declared `video/mp4`.
        const sniffed = sniffMediaType({ bytes: opened.bytes })
        const video = sniffed === 'video/mp4' || sniffed === 'video/webm' ? sniffed : undefined
        const inline = video !== undefined || inlineTypes.has(opened.mediaType)
        const headers = {
          // Content-addressed: the bytes behind an id never change.
          'cache-control': 'private, max-age=86400, immutable',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
          'content-disposition': disposition(inline && !download ? 'inline' : 'attachment', given === '' ? (opened.artifact.name ?? 'artifact') : given),
        }
        if (video === undefined)
          return HttpServerResponse.uint8Array(opened.bytes, { contentType: inline ? opened.mediaType : 'application/octet-stream', headers })
        // Only bytes the sniff proved are video can be seeked in; anything else ignores `Range` and sends the whole body.
        const seekable = { ...headers, 'accept-ranges': 'bytes' }
        const length = opened.bytes.length
        const range = parseRange(request.headers['range'], length)
        if (range === 'unsatisfiable') return HttpServerResponse.empty({ status: 416, headers: { ...seekable, 'content-range': `bytes */${length}` } })
        if (range === undefined) return HttpServerResponse.uint8Array(opened.bytes, { contentType: video, headers: seekable })
        return HttpServerResponse.uint8Array(opened.bytes.subarray(range.start, range.end + 1), {
          status: 206,
          contentType: video,
          headers: { ...seekable, 'content-range': `bytes ${range.start}-${range.end}/${length}` },
        })
      }),
      Effect.catch(error => {
        const known = refusals[error._tag]
        const refusal = known ?? { status: 500, error: `could not read the artifact (${error._tag}); retry, or check the server log` }
        return Effect.succeed(HttpServerResponse.jsonUnsafe({ error: refusal.error }, { status: refusal.status }))
      }),
      Effect.provideService(CurrentInvocation, handleInvocation),
      Effect.withSpan('artifact serve'),
    )
  }),
})

/** Mounted whatever the entry says: with the plugin off, a handle still gets the hint that names the setting. */
export const httpMount: HttpMount = context => Effect.succeed(artifactsRoute({ kernel: context.kernel, prefix: context.prefix }))
