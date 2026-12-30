import { assert, describe, it } from '@effect/vitest'
import { makeNodeHttpServer } from '@notrecode/transport/node-server'
import { fill, openSession, pairedTools, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'
import { Effect, Path, Schedule, Schema } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { ordersControls, ordersPage } from './orders-page.ts'

/**
 * The claim, on the running app: the Browser panel opens in the right sidebar, beside the conversation it belongs to, and
 * what a person does to the page there is what the thread's agent reads with `browser.snapshot`: one browser for both.
 * A desk only: a phone shows one panel at a time. Not proven here: a real model choosing to read the page.
 */

const desk: Viewport = { name: 'desktop', width: 1440, height: 900, colorScheme: 'light' }
const panel = '#browser-panel'
const picture = `${panel} [data-browser-frame]`
const asked = 'Can you check the orders page while I click through it?'
const answered = 'Yes. Open it in the Browser panel: we share that browser, so I read the page as you leave it.'

const Created = Schema.Struct({ id: Schema.String })
const Snapshot = Schema.Struct({ title: Schema.String, nodes: Schema.Array(Schema.Struct({ name: Schema.String })) })

describe('the Browser panel beside its conversation', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens in the right sidebar, and gives the agent the page as the person left it',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
          yield* server.serve(
            Effect.map(HttpServerRequest.HttpServerRequest, () =>
              HttpServerResponse.text(ordersPage, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
            ),
          )
          const origin = HttpServer.formatAddress(server.address)
          const { paths, open, pageErrors, invoke } = yield* openSession(JSON.stringify([{ text: [answered] }]), {
            env: { NOTRECODE_WEB_ENABLE: 'agent-browser' },
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          const page = yield* open(desk)
          const threadId = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: 'Check the orders page' })).id
          const tools = yield* pairedTools(page, desk)
          yield* tools.call('page.layout.open', { kind: 'thread', params: { threadId } })
          yield* seeVisible(page, `[data-thread-panel="${threadId}"]`, 90_000)
          yield* fill(page, '#message-draft', asked)
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, `[data-thread-panel="${threadId}"]`, answered)

          const opened = yield* tools.call('page.layout.open', {
            kind: 'agent-browser',
            params: { threadId },
            to: { _tag: 'Dock', side: 'right', index: 0 },
          })
          assert.isFalse(opened.isError, JSON.stringify(opened.content))
          yield* seeVisible(page, `${panel}[data-browser-state="blank"]`, 90_000)
          yield* Effect.promise(() => page.locator('[data-webmcp-pairing] button').last().click())
          yield* Effect.promise(() => page.locator('#browser-address').fill(origin))
          yield* Effect.promise(() => page.locator('#browser-address').press('Enter'))
          yield* seeVisible(page, picture, 60_000)

          const [conversation, browser] = yield* Effect.promise(() =>
            Promise.all([page.locator(`[data-thread-panel="${threadId}"]`).boundingBox(), page.locator(panel).boundingBox()]),
          )
          assert.isAtLeast(browser?.x ?? 0, (conversation?.x ?? 0) + (conversation?.width ?? Infinity) - 1, 'the browser is right of the conversation')

          const read = Effect.map(invoke('browser.snapshot', { threadId }), Schema.decodeUnknownSync(Snapshot))
          const before = yield* read
          assert.strictEqual(before.title, 'Orders')
          assert.include(
            before.nodes.map(node => node.name),
            'Add an order',
          )
          yield* Effect.promise(async () => {
            const canvas = page.locator(picture)
            const box = await canvas.boundingBox()
            const [width = 1, height = 1] = ((await canvas.getAttribute('data-browser-frame')) ?? '').split('x').map(Number)
            const { x, y } = ordersControls.add
            await page.mouse.click((box?.x ?? 0) + (x / width) * (box?.width ?? 0), (box?.y ?? 0) + (y / height) * (box?.height ?? 0))
          })
          // The page counts its orders in its title: a seventh is there because the person added it.
          yield* read.pipe(Effect.repeat({ until: seen => seen.title === 'Orders: 7', schedule: Schedule.spaced('50 millis') }), Effect.timeout('20 seconds'))
          yield* paths.shoot(page, 'browser-beside-thread-desktop.png')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Boots Vite and the kernel, a turn of the scripted model, and one sidecar Chromium.
      180_000,
    )
  })
})
