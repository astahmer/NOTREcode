import { assert, describe, it } from '@effect/vitest'
import { makeNodeHttpServer } from '@notrecode/transport/node-server'
import { openSession, pairedTools, pickOption, platform, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'
import { Effect, Path, Schema } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { runningChrome } from '@notrecode/agent-browser/testing'

/**
 * The claim, on the running app: a person picks their own Chrome in the Browser panel, sees and uses its page there, and
 * runs an expression in DevTools on it, at a desk and on a phone; the page is in that Chrome, which says so itself, and
 * closing it leaves the Chrome and its tab alone. Not proven here: a Chrome on another machine, or a hosted one.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true },
]

const panel = '#browser-panel'
const dock = `${panel} #browser-devtools`
const shop = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Shop</title><h1>Shop</h1><script>console.info("ready")</script>'

const servePage = Effect.gen(function* () {
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  yield* server.serve(
    Effect.map(HttpServerRequest.HttpServerRequest, () => HttpServerResponse.text(shop, { headers: { 'content-type': 'text/html; charset=utf-8' } })),
  )

  return HttpServer.formatAddress(server.address)
})

/** Somebody's Chrome, and what it says of its own tabs. */
const watchedChrome = Effect.gen(function* () {
  const { endpoint } = yield* runningChrome
  const tabs = Effect.promise(async () => (await fetch(`${endpoint}/json/list`)).json()).pipe(
    Effect.map(answer => Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ type: Schema.String, title: Schema.String })))(answer)),
    Effect.map(all => all.filter(each => each.type === 'page').map(each => each.title)),
  )

  return { endpoint, tabs }
})

describe('a Chrome that already runs, in the Browser panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens a page in the Chrome a person picks, with its DevTools, and leaves that Chrome as it was',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const origin = yield* servePage
          const chrome = yield* watchedChrome
          const before = yield* chrome.tabs
          const { paths, open, pageErrors, invoke } = yield* openSession('[]', {
            env: { NOTRECODE_WEB_ENABLE: 'agent-browser,browser-cdp' },
            server: 'own',
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          yield* invoke('config.set', { key: 'browser-cdp.endpoint', value: chrome.endpoint })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const created = yield* invoke('threads.create', { title: 'Check the shop' })
            const threadId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(created).id
            const tools = yield* pairedTools(page, viewport)
            yield* tools.call('page.layout.open', { kind: 'agent-browser', params: { threadId } })
            yield* seeVisible(page, `${panel}[data-browser-state="blank"]`, 90_000)
            // The pairing is the test's own way in; put away, the pictures show what a person has.
            yield* Effect.promise(() => page.locator('[data-webmcp-pairing] button').last().click())

            yield* pickOption(page, 'browser-engine', 'cdp')
            // The picture shows the choice itself: the list open at a desk. A phone blurs what is behind a list, so there it is closed.
            const picked = page.locator('[data-select-option="browser-engine"][data-value="cdp"]')
            yield* Effect.promise(() => page.locator('#browser-engine').click())
            yield* Effect.promise(() => picked.waitFor({ state: 'visible' }))
            if (viewport.touch !== true) yield* paths.shoot(page, 'browser-cdp-desktop.png')
            yield* Effect.promise(() => picked.click())
            yield* Effect.promise(() => picked.waitFor({ state: 'hidden' }))
            if (viewport.touch === true) yield* paths.shoot(page, 'browser-cdp-phone.png')
            yield* Effect.promise(() => page.locator('#browser-address').fill(origin))
            yield* Effect.promise(() => page.locator('#browser-address').press('Enter'))
            yield* seeVisible(page, `${panel}[data-browser-state="live"]`, 60_000)
            yield* seeVisible(page, `${panel} [data-browser-frame]`, 60_000)
            assert.deepStrictEqual((yield* chrome.tabs).toSorted(), [...before, 'Shop'].toSorted(), 'the page is in that Chrome')

            yield* Effect.promise(() => page.locator('[data-browser-action="devtools"]').click())
            yield* seeVisible(page, `${dock}[data-browser-devtools="open"]`, 60_000)
            const devTools = page.frameLocator(`${dock} iframe`)
            yield* Effect.promise(() => devTools.getByText('ready').first().waitFor({ timeout: 30_000 }))
            yield* Effect.promise(() => devTools.locator('.console-view .cm-content').click())
            yield* Effect.promise(() => page.keyboard.type('document.title = "Shop " + 6 * 7'))
            yield* Effect.promise(() => page.keyboard.press('Enter'))
            yield* Effect.promise(() => devTools.locator('.console-user-command-result').getByText('Shop 42').waitFor({ timeout: 20_000 }))
            assert.include(yield* chrome.tabs, 'Shop 42', 'its own page took what DevTools ran')

            yield* invoke('browser.close', { threadId })
            assert.deepStrictEqual(yield* chrome.tabs, before, 'the tabs its owner has are the ones left')
            yield* Effect.promise(() => page.close())
          }

          // Chromium’s own remark: DevTools may not take the focus by itself out of a frame, which is wanted.
          assert.deepStrictEqual(
            pageErrors.filter(error => !error.startsWith('Blocked autofocusing on a ')),
            [],
            'no page errors on any page',
          )
        }).pipe(Effect.scoped),
      // Boots Vite and the kernel, a Chromium to attach to, and DevTools on two pages.
      240_000,
    )
  })
})
