import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { assertBrowserSafe } from '@notrecode/kernel-test/browser-safe'
import { repositoryRootOf } from '@notrecode/kernel-test/repository-root'

/**
 * `@notrecode/transport/server` is the transport entry a page may import: the relay host code that runs in the browser
 * takes the frame protocol from it, so it must not reach `node:http` (or any other `node:` builtin) through
 * `node-server.ts`. This walks the entry's import graph over the modules this repository owns and fails on the first
 * thing a browser cannot run — the same guard `packages/sdk/test/browser-entry.test.ts` puts on the SDK's `/client`
 * entry. Vite only warns "externalized for browser compatibility", and the page breaks at run time.
 */

/** Bare specifiers the browser build may resolve. Add one only with the reason it is browser-safe. */
const browserSafe = new Set([
  'effect',
  // The server's frame protocol reads and writes `Socket.Socket` values; a page passes an in-memory or relay channel.
  'effect/socket',
  // `HttpServerRequest` / `HttpServerResponse` types and the platform-neutral app: `effect/http`, not a Node server.
  'effect/http',
  // Contract fingerprints hash with `Digest.layerWebCrypto`: the global WebCrypto every supported runtime has.
  'effect/crypto',
])

/** Node-only packages a plausible edit would pull in: the platform layer, the socket library, and the server-side ones. */
const nodeOnly = new Set(['@effect/platform-node', 'ws', '@notrecode/host', '@notrecode/runtime', '@notrecode/plugin-host'])

const PackageManifest = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  exports: Schema.optionalKey(Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Json)])),
})

describe('transport server entry', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'the `/server` entry imports nothing Node-only, so a page can take the frame protocol from it',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const repository = yield* repositoryRootOf(import.meta.url)
          const graph = yield* assertBrowserSafe({
            entry: path.join(repository, 'packages', 'transport', 'src', 'server-entry.ts'),
            allowed: browserSafe,
            nodeOnly,
          })

          assert.isAtLeast(graph.modules.length, 4, 'the walk found no modules: check the entry path')
        }),
      // Reads ~10 modules and parses each.
      10_000,
    )

    it.effect('`/server` points at the browser-safe entry, and the root entry keeps the Node bindings', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = path.dirname(path.dirname(path.dirname(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))))))
        const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PackageManifest))(
          yield* fs.readFileString(path.join(repository, 'packages', 'transport', 'package.json')),
        )
        assert.deepStrictEqual(manifest.exports, {
          '.': './src/index.ts',
          // What a page passes as `ConnectOptions.loadCode`; kept out of `./client` so servers and the SDK bundle do not carry it.
          './chunk-tries': './src/chunk-tries.ts',
          './client': './src/client.ts',
          // The page's socket wrapper that revalidates reads; kept out of `./client` so the SDK bundle does not carry it.
          './conditional-reads': './src/conditional-reads.ts',
          './contracts': './src/contracts.ts',
          // A plugin's HTTP mount app (`notrecode.mounts`): the types a mount module declares, no Node server (afbb551d9c20).
          './http-mount': './src/http-mount.ts',
          // The one Node HTTP server factory, for a process that needs no other part of the transport.
          './node-server': './src/node-server.ts',
          './server': './src/server-entry.ts',
          // `packages/replay` digests a recording's footer with this module rather than a second copy of SHA-256.
          './sha256': './src/sha256.ts',
          // The page's sync inspector: what a page's reads hold now, from the client's own maps; no Node binding.
          './sync-snapshot': './src/sync-snapshot.ts',
        })

        // Every existing `from '@notrecode/transport'` keeps its `serve`/`makeNodeHttpServer`.
        const root = yield* Effect.promise(() => import('../src/index.ts'))
        assert.isFunction(root.serve)
        assert.isFunction(root.makeNodeHttpServer)
        assert.isFunction(root.serveSocket)
        assert.isFunction(root.makeTransportApp)

        const server = yield* Effect.promise(() => import('../src/server-entry.ts'))
        assert.isFunction(server.serveSocket)
        assert.isFunction(server.makeTransportApp)
        assert.isFunction(server.layerStaticTokens)
        assert.isFunction(server.Authenticate)
        // The browser entry carries only the platform-neutral surface: no Node server factory, no Node serve.
        assert.notInclude(Object.keys(server), 'makeNodeHttpServer')
        assert.notInclude(Object.keys(server), 'serve')
      }),
    )
  })
})
