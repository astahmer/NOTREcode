import { makeNodeHttpServer } from '@notrecode/transport'
import { Effect, FileSystem, Option, Path } from 'effect'
import { HttpClient, HttpClientRequest, FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse, Mime } from 'effect/http'

/** One tag the dev entry adds to the page's head: the transport's address and the token the page signs in with. */
export interface PageMeta {
  readonly name: string
  readonly content: string
}

const withMeta = (html: string, metas: ReadonlyArray<PageMeta>) =>
  html.replace('<head>', `<head>${metas.map(meta => `<meta name="${meta.name}" content="${meta.content}">`).join('')}`)

/**
 * The page from a finished build (`page-build.ts`), answered as the Vite dev server answers it: the same meta tags, the
 * app's index for a path that names no file (the pairing page's), and a plugin frame from the transport. Nothing is
 * compiled, and the directory is only read, so any number of sessions share it.
 */
export const serveBuiltPage = Effect.fn('built page serve')(function* (options: {
  readonly directory: string
  readonly host: string
  readonly port: number
  /** The transport's `http://host:port`, which answers `/ui/frame/*`. */
  readonly transport: string
  readonly metas: (as: string) => ReadonlyArray<PageMeta>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const index = yield* fs.readFileString(path.join(options.directory, 'index.html'))
  const listed = yield* fs.readDirectory(options.directory, { recursive: true })
  const files = new Set(listed.map(file => `/${file.split(path.sep).join('/')}`))
  const server = yield* makeNodeHttpServer({ port: options.port, host: options.host })

  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const url = new URL(request.url, 'http://page')
      if (url.pathname.startsWith('/ui/frame/')) {
        const client = yield* HttpClient.HttpClient
        return HttpServerResponse.fromClientResponse(yield* client.execute(HttpClientRequest.get(`${options.transport}${request.url}`)))
      }
      const found =
        url.pathname === '/index.html' || !files.has(url.pathname)
          ? Option.none()
          : yield* Effect.option(fs.readFile(path.join(options.directory, url.pathname)))
      if (Option.isSome(found))
        return HttpServerResponse.uint8Array(found.value, {
          contentType: Option.getOrElse(Mime.getType(url.pathname), () => 'application/octet-stream'),
          headers: { 'cache-control': 'no-cache' },
        })

      return HttpServerResponse.text(withMeta(index, options.metas(url.searchParams.get('as') ?? '')), {
        contentType: 'text/html; charset=utf-8',
        headers: { 'cache-control': 'no-store' },
      })
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  )

  return HttpServer.formatAddress(server.address)
})
