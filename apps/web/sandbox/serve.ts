import { Console, Effect, Path, Schema } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { build } from 'vite'
import type { SceneIndexEntry } from '@notrecode/web-testing/scenes/discovery'
import { SceneIndex } from '@notrecode/web-testing/scenes/discovery'
import { sandboxViteConfig } from './vite-config.ts'

/**
 * The viewer's server (`plans/sandbox.md` §4.5): one in-memory Vite build of `apps/web/sandbox`, served on a loopback
 * port through the transport's Node HTTP server factory. `serveSandbox` is what `main.ts` runs and what the system test
 * drives, so the test proves the page a person opens, on the port it actually got.
 */

/** A viewer that could not be built: its own failure, named, instead of a script that dies with a stack. */
export class SandboxBuildFailed extends Schema.TaggedError<SandboxBuildFailed>()('SandboxBuildFailed', {
  reason: Schema.String,
  hint: Schema.String,
}) {
  override get message(): string {
    return `the scene viewer did not build: ${this.reason}`
  }

  /**
   * A failed build said on stderr, reason and recovery, before the script exits with 1. `NodeRuntime.runMain` logs a
   * failure on stdout, where a page test reads only the address line and drops the rest: a test that starts the viewer
   * pipes its stderr, so this is the one line that reaches its log ("the scene viewer exited with 1" alone named no cause).
   */
  static said<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.tapError(effect, error => (error instanceof SandboxBuildFailed ? Console.error(`${error.message}\n${error.hint}`) : Effect.void))
  }
}

/** The viewer's failed build, with its recovery: the page a person opens is the build's error, named. */
const buildFailed = (error: unknown) =>
  new SandboxBuildFailed({
    reason: error instanceof Error ? error.message : String(error),
    hint: 'Fix the viewer or the scene declaration the Vite error names, then run `pnpm run sandbox` again.',
  })

/** What a served viewer holds: where it listens, and every built file by its URL name. */
export interface SandboxPages {
  readonly url: string
  readonly port: number
  readonly files: ReadonlyArray<{ readonly fileName: string; readonly text: string }>
}

/**
 * The repository root, as discovery walks it. `packages/ui-scenes/test/discovery.test.ts` reads the same location from
 * `import.meta.url`, so the viewer lists what that test proves discovery finds.
 */
const root = new URL('../../../', import.meta.url).pathname.replace(/(?<=.)\/$/u, '')

/**
 * The index the viewer lists, as discovery finds it: what the system test asserts the page draws and what the capture
 * runner names its files after. Discovery imports every `plugins/<id>/ui/scenes.ts` by path, so this is Node-only.
 */
export const sandboxIndex = () => SceneIndex.discover(root)

/**
 * The viewer, built in memory. The discovered scene index is the artifact: the page holds declarations alone, and a
 * component loads with the scene that opens it.
 */
export const buildSandbox = (index: ReadonlyArray<SceneIndexEntry>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const cacheDir = path.join(root, 'node_modules/.cache/notrecode-sandbox')
    const result = yield* Effect.tryPromise({ try: () => build(sandboxViteConfig({ root, index, cacheDir })), catch: buildFailed })

    const outputs = Array.isArray(result) ? result : 'output' in result ? [result] : []
    return outputs.flatMap(output =>
      output.output.map(file => ({
        fileName: file.fileName,
        text: file.type === 'asset' ? (typeof file.source === 'string' ? file.source : new TextDecoder().decode(file.source)) : file.code,
      })),
    )
  })

/** The built file a URL asks for: `/` is the page, and a URL the page routes itself answers with the page. */
const fileFor = (files: SandboxPages['files'], requestUrl: string) => {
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

/**
 * A file under `assets/` carries the hash of its content in its name, so a browser may keep it: a run that opens every
 * scene loads and compiles the viewer once, not once per scene. The page itself is asked for again each time.
 */
const cacheControl = (fileName: string): string => (fileName.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-store')

/** Builds the viewer and serves it on a free loopback port; closing the scope stops the server. */
export const serveSandbox = Effect.fn('sandbox serve')(function* () {
  const { makeNodeHttpServer } = yield* Effect.tryPromise({ try: () => import('@notrecode/transport'), catch: buildFailed })
  const index = yield* sandboxIndex()
  const files = yield* buildSandbox(index)
  // No `websocket` factory: the viewer serves files, and the transport's WebSocketServer kept its listener open for
  // requests nothing answers (the transport lesson: without client tracking it closes at once, with tracking it waits).
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  const url = HttpServer.formatAddress(server.address)
  yield* server.serve(
    Effect.flatMap(HttpServerRequest.HttpServerRequest, request => {
      const found = fileFor(files, request.url)
      if (found === undefined) return Effect.succeed(HttpServerResponse.text('the viewer built no index.html', { status: 500 }))
      return Effect.succeed(
        HttpServerResponse.text(found.text, { headers: { 'content-type': contentType(found.fileName), 'cache-control': cacheControl(found.fileName) } }),
      )
    }),
  )

  return { url, port: Number(new URL(url).port), files }
})
