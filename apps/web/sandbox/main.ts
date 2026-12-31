import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { makeNodeHttpServer } from '@notrecode/transport'
import { SandboxBuildFailed, sandboxIndex, buildSandbox } from './serve.ts'

/**
 * `pnpm run sandbox` (`plans/sandbox.md` §4.5): the standalone viewer of every declared scene, built in memory and served
 * on a free loopback port. Its module graph starts here and ends in the viewer, never in `apps/web`: the production build
 * (`apps/web/src/build.ts`) does not read this directory, and `apps/web/test/scenes-production.test.ts` proves no chunk
 * holds it. Nothing connects to a kernel: a scene answers from its fixtures through the fake kernel.
 *
 * One `HttpServer` from the transport's Node factory, no WebSocket: a loopback file server has nothing to upgrade. The one
 * route that is not a built file is a plugin's `features.json`, which a per-plugin page (`?plugin=<id>`) fetches: it is
 * read from the checkout on each request, so a feature list is edited as JSON and never bundled into a page.
 */

/** The repository root, as the served files and the feature lists are read from it. */
const root = new URL('../../../', import.meta.url).pathname.replace(/(?<=.)\/$/u, '')

/** The one runtime route: a plugin's own feature list, by id. */
const featuresRoute = /^\/plugins\/([a-z][a-z\d]*(?:-[a-z\d]+)*)\/features\.json$/u

/** The built file a URL asks for: `/` is the page, and a URL the page routes itself answers with the page. */
const fileFor = (files: ReadonlyArray<{ readonly fileName: string; readonly text: string }>, requestUrl: string) => {
  const pathname = new URL(requestUrl, 'http://sandbox.invalid').pathname.replace(/^\//u, '')
  return files.find(file => file.fileName === (pathname === '' ? 'index.html' : pathname)) ?? files.find(file => file.fileName === 'index.html')
}

const contentType = (fileName: string): string => {
  if (fileName.endsWith('.html')) return 'text/html; charset=utf-8'
  if (fileName.endsWith('.css')) return 'text/css; charset=utf-8'
  if (fileName.endsWith('.svg')) return 'image/svg+xml'
  if (fileName.endsWith('.json')) return 'application/json'
  return 'text/javascript; charset=utf-8'
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const index = yield* sandboxIndex()
  const files = yield* SandboxBuildFailed.said(buildSandbox(index))
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  yield* server.serve(
    Effect.flatMap(HttpServerRequest.HttpServerRequest, request => {
      const named = featuresRoute.exec(new URL(request.url, 'http://sandbox.invalid').pathname)
      const plugin = named?.[1]
      if (plugin !== undefined) {
        const file = path.join(root, 'plugins', plugin, 'features.json')
        return Effect.matchEffect(fs.readFileString(file), {
          onFailure: () =>
            Effect.succeed(
              HttpServerResponse.text(`the viewer has no ${file}: write the plugin's features.json, or open a scene without ?plugin= in the link.`, {
                status: 404,
              }),
            ),
          onSuccess: body => Effect.succeed(HttpServerResponse.text(body, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })),
        })
      }
      const found = fileFor(files, request.url)
      if (found === undefined) return Effect.succeed(HttpServerResponse.text('the viewer built no index.html', { status: 500 }))
      return Effect.succeed(HttpServerResponse.text(found.text, { headers: { 'content-type': contentType(found.fileName), 'cache-control': 'no-store' } }))
    }),
  )
  const url = HttpServer.formatAddress(server.address)
  yield* Console.log(`ui scenes viewer: ${url}`)
  yield* Console.log(`${files.length} file(s): ${files.map(file => file.fileName).join(', ')}`)
  yield* Console.log(`${index.length} plugin page(s): ${index.map(entry => `${url}/?plugin=${entry.scenes.plugin}`).join(', ')}`)
  yield* Effect.never
})

NodeRuntime.runMain(Effect.scoped(program).pipe(Effect.provide(NodeServices.layer)))
