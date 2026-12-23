import { Effect } from 'effect'
import { createServer, loadEnv } from 'vite'
import { webViteConfig } from '../vite-config.ts'
import type { PageMeta } from './built-page.ts'

/** The page compiled on demand by a Vite dev server, with hot reload. Loaded only when a session wants it: Vite is most of an import second. */
export const serveVitePage = Effect.fn('vite page serve')(function* (options: {
  readonly root: string
  readonly host: string
  readonly port: number
  readonly open: boolean
  readonly transport: string
  readonly metas: (as: string) => ReadonlyArray<PageMeta>
}) {
  // Vite's own environment read, so the islands' devtools flag reaches the config without this entry touching the process
  // global: `loadEnv` merges the `NOTRECODE_*` variables of the shell with the root's `.env` files.
  const shared = webViteConfig({ root: options.root, env: loadEnv('development', options.root, 'NOTRECODE_') })
  const vite = yield* Effect.acquireRelease(
    Effect.promise(() =>
      createServer({
        ...shared,
        plugins: [
          ...(shared.plugins ?? []),
          {
            name: 'notrecode-dev-boot',
            transformIndexHtml: (_html, ctx) => {
              const as = ctx.originalUrl === undefined ? '' : (new URL(ctx.originalUrl, 'http://dev').searchParams.get('as') ?? '')
              return options.metas(as).map(meta => ({ tag: 'meta', attrs: { name: meta.name, content: meta.content }, injectTo: 'head' as const }))
            },
          },
        ],
        server: {
          ...shared.server,
          host: options.host,
          port: options.port,
          strictPort: options.port !== 0,
          open: options.open,
          warmup: { clientFiles: ['./src/web/entry.ts'] },
          // A plugin frame's document is the server's (`/ui/frame/<plugin>/<file>`, web-app's route) at the page's own
          // origin, as `notre serve` serves it: without this Vite answers the app's index and the frame draws nothing.
          proxy: { '/ui/frame/': options.transport },
        },
      }).then(created => created.listen()),
    ),
    created => Effect.promise(() => created.close()),
  )
  const address = vite.httpServer?.address()
  const port = address !== null && typeof address === 'object' ? address.port : options.port

  return `http://${options.host}:${port}`
})
