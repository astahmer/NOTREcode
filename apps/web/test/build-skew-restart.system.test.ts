import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { chromium, type Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { build } from 'vite'

/**
 * Owner 2026-12-18: "Server updated" stayed after Restart server in the UI. The restart replaces the server, never the
 * page, so a page older than the server it reconnects to kept offering the reload. A restart the page asked for itself is
 * the person's chosen moment: the reconnect after it reloads at once. Any other reconnect still offers, and a restart
 * onto the page's own build reloads nothing.
 */
const fixture = `${import.meta.dirname}/fixtures/build-skew-restart`
const origin = 'http://skew-restart.test'

const manifest = (build: string, shell: string) => JSON.stringify({ build, shell, stylesheet: null, views: {} })
const own = manifest('build-a', 'shell-a')
const newer = manifest('build-b', 'shell-b')

/** One page on the fixture's build, whose server answers `served()` for the manifest; counts the page's loads. */
const opened = (options: { readonly served: () => string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-build-skew-restart-' })
    const dist = path.join(root, 'dist')
    yield* Effect.promise(() => build({ configFile: false, root: fixture, logLevel: 'silent', build: { outDir: dist, emptyOutDir: true, minify: false } }))
    const browser = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch()),
      launched => Effect.promise(() => launched.close()),
    )
    const page = yield* Effect.promise(() => browser.newPage())
    const loads = { count: 0 }
    page.on('load', () => {
      loads.count += 1
    })
    yield* Effect.promise(() =>
      page.route(`${origin}/**`, async route => {
        const pathname = new URL(route.request().url()).pathname
        if (pathname === '/views/manifest.json') return route.fulfill({ status: 200, body: options.served(), contentType: 'application/json' })
        const file = path.join(dist, pathname === '/' ? 'index.html' : pathname)
        const body = await Effect.runPromise(fs.readFile(file).pipe(Effect.option, Effect.provide(NodeServices.layer)))
        if (body._tag === 'None') return route.fulfill({ status: 404, body: 'not found' })
        await route.fulfill({ status: 200, body: Buffer.from(body.value), contentType: file.endsWith('.html') ? 'text/html' : 'text/javascript' })
      }),
    )
    yield* Effect.promise(() => page.goto(`${origin}/`))
    yield* Effect.promise(() => page.locator('#reconnect').waitFor())

    return { page, loads }
  })

const settle = (page: Page) => Effect.promise(() => page.waitForTimeout(1_000))

describe('a restart the page asked for', () => {
  it.live(
    'reloads onto the newer build the restarted server serves',
    () =>
      Effect.gen(function* () {
        let served = own
        const { page, loads } = yield* opened({ served: () => served })
        yield* Effect.promise(() => page.click('#restart'))
        served = newer
        yield* Effect.promise(() => Promise.all([page.waitForEvent('load', { timeout: 5_000 }), page.click('#reconnect')]))
        assert.strictEqual(loads.count, 2)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'offers instead when the reconnect follows no restart of its own',
    () =>
      Effect.gen(function* () {
        let served = own
        const { page, loads } = yield* opened({ served: () => served })
        served = newer
        yield* Effect.promise(() => page.click('#reconnect'))
        yield* Effect.promise(() => page.locator('#updates', { hasText: '1' }).waitFor({ timeout: 5_000 }))
        yield* settle(page)
        assert.strictEqual(loads.count, 1)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'reloads nothing when the restarted server runs the page own build',
    () =>
      Effect.gen(function* () {
        const { page, loads } = yield* opened({ served: () => own })
        yield* Effect.promise(() => page.click('#restart'))
        yield* Effect.promise(() => page.click('#reconnect'))
        yield* settle(page)
        assert.strictEqual(loads.count, 1)
        assert.strictEqual(yield* Effect.promise(() => page.locator('#updates').innerText()), '')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
