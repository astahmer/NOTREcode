import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { makeNodeHttpServer } from '@notrecode/transport'
import { openSession, pairedTools, platform, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'
import { Effect, Path, Schema } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { parseSync, Visitor } from 'oxc-parser'
import { topLevelAwaits } from '../src/devtools-files.ts'
import { ordersPage } from './orders-page.ts'

/**
 * Chrome's own DevTools in the Browser panel of the running app: the button opens its console on the page the panel
 * shows, a person runs an expression there and the page takes it, at a desk and on a phone. The page, its Chromium and
 * DevTools are real. What this does not prove: a page served by `notre serve` (`http-mount` answers there too) or a relay.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800, colorScheme: 'dark' },
  { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true },
]

const panel = '#browser-panel'
const dock = `${panel} #browser-devtools`

const servePage = Effect.gen(function* () {
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  yield* server.serve(
    Effect.map(HttpServerRequest.HttpServerRequest, () => HttpServerResponse.text(ordersPage, { headers: { 'content-type': 'text/html; charset=utf-8' } })),
  )

  return HttpServer.formatAddress(server.address)
})

/** Whether a module waits at its top level: outside every function of it. */
const waitsAtTop = (name: string, code: string) => {
  let inside = 0
  let waits = false
  const enter = () => void (inside += 1)
  const leave = () => void (inside -= 1)
  new Visitor({
    FunctionDeclaration: enter,
    'FunctionDeclaration:exit': leave,
    FunctionExpression: enter,
    'FunctionExpression:exit': leave,
    ArrowFunctionExpression: enter,
    'ArrowFunctionExpression:exit': leave,
    AwaitExpression: () => {
      if (inside === 0) waits = true
    },
    ForOfStatement: node => {
      if (node.await && inside === 0) waits = true
    },
  }).visit(parseSync(name, code).program)
  return waits
}

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

describe('DevTools in the Browser panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens Chrome’s console on the page, and runs what a person types there',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const origin = yield* servePage
          const { paths, open, pageErrors } = yield* openSession('[]', {
            env: { NOTRECODE_WEB_ENABLE: 'agent-browser' },
            server: 'own',
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })

          const errors: Array<string> = []
          let seen = 0
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
            const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
            if (server === null || token === null) return assert.fail('the page carries no address of its server')
            const call = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
            const { id: threadId } = Schema.decodeUnknownSync(Created)(yield* call('threads.create', { title: 'Search in the orders page' }))
            const modules = new Set<string>()
            page.on('response', answer => {
              const url = answer.url()
              if (url.includes('/browser-devtools/') && url.endsWith('.js')) modules.add(url)
            })
            const tools = yield* pairedTools(page, viewport)
            yield* tools.call('page.layout.open', { kind: 'agent-browser', params: { threadId } })
            yield* seeVisible(page, `${panel}[data-browser-state="blank"]`, 90_000)
            // The pairing is the test's own way in; put away, the pictures show what a person has.
            yield* Effect.promise(() => page.locator('[data-webmcp-pairing] button').last().click())
            yield* Effect.promise(() => page.locator('#browser-address').fill(origin))
            yield* Effect.promise(() => page.locator('#browser-address').press('Enter'))
            yield* seeVisible(page, `${panel}[data-browser-state="live"]`, 60_000)

            yield* Effect.promise(() => page.locator('[data-browser-action="devtools"]').click())
            yield* seeVisible(page, `${dock}[data-browser-devtools="open"]`, 60_000)
            const devTools = page.frameLocator(`${dock} iframe`)
            // What the page logged before DevTools was there is told again, as Chrome does.
            yield* Effect.promise(() => devTools.getByText('Stock is low').waitFor({ timeout: 30_000 }))
            yield* Effect.promise(() => devTools.locator('.console-view .cm-content').click())
            yield* Effect.promise(() => page.keyboard.type('document.title = "Changed " + 6 * 7'))
            yield* Effect.promise(() => page.keyboard.press('Enter'))
            yield* Effect.promise(() => devTools.locator('.console-user-command-result').getByText('Changed 42').waitFor({ timeout: 20_000 }))
            assert.include(yield* call('browser.snapshot', { threadId }), 'Changed 42', 'the page itself took it')
            yield* paths.shoot(page, `browser-devtools-${viewport.name}.png`)

            // Safari before 27 does not start DevTools when one of its modules waits at its top level. No engine here is that
            // old, so the files themselves are read: those DevTools loaded, and those known to wait as Chromium wrote them.
            const root = [...modules].find(url => url.endsWith('/core/platform/platform.js'))?.slice(0, -'core/platform/platform.js'.length)
            if (root === undefined) return assert.fail('DevTools loaded no platform.js')
            for (const { path: file } of topLevelAwaits) modules.add(root + file)
            assert.isAbove(modules.size, 50)
            const waiting: Array<string> = []
            for (const url of modules) {
              const answer = yield* Effect.promise(() => page.request.get(url))
              assert.strictEqual(answer.status(), 200, url)
              if (waitsAtTop(url, yield* Effect.promise(() => answer.text()))) waiting.push(url.slice(root.length))
            }
            assert.deepStrictEqual(waiting, [], 'a module of DevTools waits at its top level: say it otherwise in devtools-files.ts')

            const heightOf = () => page.locator(dock).evaluate(node => node.getBoundingClientRect().height)
            const before = yield* Effect.promise(heightOf)
            const handle = yield* Effect.promise(() => page.locator('#browser-devtools-handle').boundingBox())
            if (handle === null) return assert.fail('DevTools has no handle')
            const [x, y] = [handle.x + handle.width / 2, handle.y + handle.height / 2]
            yield* Effect.promise(async () => {
              await page.mouse.move(x, y)
              await page.mouse.down()
              // Down over the frame, which would keep the pointer to itself.
              await page.mouse.move(x, y + 30)
              await page.mouse.move(x, y + 60)
              await page.mouse.up()
            })
            yield* Effect.promise(() =>
              page.waitForFunction(
                ([to, was]) => {
                  const node = document.querySelector(to)
                  return node !== null && Math.abs(node.getBoundingClientRect().height - (was - 60)) <= 2
                },
                [dock, before] as const,
              ),
            )

            yield* Effect.promise(() => page.locator('[data-browser-action="devtools"]').click())
            assert.strictEqual(yield* Effect.promise(() => page.locator(dock).count()), 0)

            errors.push(...pageErrors.slice(seen))
            const unprovoked = pageErrors.length
            // One that breaks while it starts says so and offers another try: its page loads all the same, and stays empty.
            const texts = '**/core/i18n/locales/en-US.json'
            yield* Effect.promise(() => page.route(texts, route => route.abort()))
            yield* Effect.promise(() => page.locator('[data-browser-action="devtools"]').click())
            yield* seeVisible(page, `${dock}[data-browser-devtools="lost"]`, 30_000)
            assert.match(yield* Effect.promise(() => page.locator('#browser-devtools-lost').innerText()), /did not start in this browser \(/u)
            yield* Effect.promise(() => page.unroute(texts))
            // The two it was made to have: the file that did not come, and what DevTools said of it.
            const provoked = pageErrors.slice(unprovoked)
            seen = pageErrors.length
            assert.isTrue(
              provoked.some(error => error.includes("No locale data registered for 'en-US'")),
              provoked.join('\n'),
            )
            yield* Effect.promise(() => page.locator(dock).getByRole('button', { name: 'Retry' }).click())
            yield* seeVisible(page, `${dock}[data-browser-devtools="open"]`, 60_000)
            yield* call('browser.close', { threadId })
            yield* Effect.promise(() => page.close())
          }

          // Chromium’s own remark: DevTools may not take the focus by itself out of a frame, which is wanted.
          errors.push(...pageErrors.slice(seen))
          assert.deepStrictEqual(
            errors.filter(error => !error.startsWith('Blocked autofocusing on a ')),
            [],
            'no page errors on any page',
          )
        }).pipe(Effect.scoped),
      // Boots Vite and the kernel, copies DevTools out of Chromium once, and runs it on two pages.
      240_000,
    )
  })
})
