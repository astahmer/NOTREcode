import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path, type Schema, type Scope } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { runCliIn, runMainIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const page = `<!doctype html><html><head><title>Release notes</title></head><body>
<nav>Home · Docs</nav>
<main><h1>notrecode 0.1</h1><p>Adds <strong>web.fetch</strong> and <a href="/search">web.search</a>.</p><ul><li>SSRF guard</li><li>ETag cache</li></ul></main>
<footer>footer</footer></body></html>`

/** A local site and a SearXNG-shaped search endpoint: the CLI reaches both over real HTTP. */
const fixture = Effect.gen(function* () {
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  return yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest

        const url = new URL(request.url, 'http://fixture')
        if (url.pathname === '/notes') return HttpServerResponse.text(page, { contentType: 'text/html; charset=utf-8', headers: { etag: '"n1"' } })
        if (url.pathname === '/searx/search')
          return HttpServerResponse.text(
            JSON.stringify({
              results: [
                {
                  title: 'The Rust Book: ownership',
                  url: 'https://doc.rust-lang.org/book/ch04-00-understanding-ownership.html',
                  content: 'Ownership is a set of rules…',
                },
                { title: 'Rust by Example', url: 'https://doc.rust-lang.org/rust-by-example/scope/move.html', content: '' },
              ],
            }),
            { contentType: 'application/json' },
          )
        return HttpServerResponse.text('not found', { status: 404 })
      }),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))
})

const withConfig = (config: Schema.Json) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dirs = yield* scratch
    yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { 'web-tools': { config } } } }))

    return dirs
  })

// Each command boots the CLI runtime in-process: about 1.5 s on an idle host, 6 s at the load-30 a shard runs at (six
// boots in one 10 s test timed out there three times in a day), so each test runs two of them with room for that load.
const configured = Effect.gen(function* () {
  const base = yield* fixture
  const dirs = yield* withConfig({ fetch: { allowHosts: ['127.0.0.1'] }, search: { providers: [{ id: 'searxng', url: `${base}/searx` }] } })
  const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

  return { base, run }
})

describe('notre web', () => {
  live(
    'fetch prints readable markdown with the untrusted marker, and its text as JSON',
    () =>
      Effect.gen(function* () {
        const { base, run } = yield* configured
        const fetched = yield* run(['web', 'fetch', `${base}/notes`])
        assert.isTrue(fetched.success, fetched.output)
        assert.strictEqual(fetched.stdout.trim(), `# notrecode 0.1\n\nAdds **web.fetch** and [web.search](${base}/search).\n\n- SSRF guard\n- ETag cache`)
        assert.include(fetched.stderr, 'untrusted web content')
        assert.include(fetched.stderr, 'title: Release notes')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'web-fetch',
          command: 'notre web fetch http://127.0.0.1:<port>/notes',
          text: fetched.output,
          replace: [[base, 'http://127.0.0.1:<port>']],
        })

        const json = yield* run(['web', 'fetch', `${base}/notes`, '--format', 'text', '--json'])
        assert.isTrue(json.success, json.output)
        const parsed: { readonly untrusted: boolean; readonly cache: string; readonly content: string } = JSON.parse(json.stdout)
        assert.strictEqual(parsed.untrusted, true)
        assert.include(parsed.content, 'Adds web.fetch and web.search.')
      }),
    30_000,
  )

  live(
    'search and providers render',
    () =>
      Effect.gen(function* () {
        const { base, run } = yield* configured
        const searched = yield* run(['web', 'search', 'rust ownership', '--limit', '2'])
        assert.isTrue(searched.success, searched.output)
        assert.include(
          searched.stdout,
          '1. The Rust Book: ownership\n   https://doc.rust-lang.org/book/ch04-00-understanding-ownership.html\n   Ownership is a set of rules…',
        )
        assert.include(searched.stderr, 'searxng: 2 result(s) for "rust ownership"')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'web-search',
          command: 'notre web search "rust ownership" --limit 2',
          text: searched.output,
          replace: [[base, 'http://127.0.0.1:<port>']],
        })

        const providers = yield* run(['web', 'providers'])
        assert.isTrue(providers.success, providers.output)
        assert.match(providers.stdout, /^searxng\s+SearXNG\s+yes/mu)
        assert.match(providers.stdout, /^brave\s+Brave Search\s+no\s+apiKey secret:BRAVE/mu)
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'web-providers',
          command: 'notre web providers',
          text: providers.output,
          replace: [[base, 'http://127.0.0.1:<port>']],
        })
      }),
    30_000,
  )

  live(
    'refusals and missing providers give a hint',
    () =>
      Effect.gen(function* () {
        const base = yield* fixture
        const guarded = yield* withConfig({})
        const blocked = yield* runMainIn({ home: guarded.home, project: guarded.project, args: ['web', 'fetch', `${base}/notes`] })
        assert.strictEqual(blocked.exitCode, 1)
        assert.include(blocked.stderr, 'is a loopback address')
        assert.include(blocked.stderr, 'allowHosts')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'web-fetch-blocked',
          command: 'notre web fetch http://127.0.0.1:<port>/notes',
          text: blocked.output,
          replace: [[base, 'http://127.0.0.1:<port>']],
        })

        const unconfigured = yield* runMainIn({ home: guarded.home, project: guarded.project, args: ['web', 'search', 'rust'] })
        assert.strictEqual(unconfigured.exitCode, 1)
        assert.include(unconfigured.stderr, 'no web search provider is configured')
        assert.include(unconfigured.stderr, 'secret:BRAVE')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'web-search-unconfigured',
          command: 'notre web search rust',
          text: unconfigured.output,
          replace: [],
        })
      }),
    30_000,
  )
})
