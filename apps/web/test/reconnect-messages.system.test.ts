import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page, WebSocketRoute } from '@playwright/test'
import { Effect } from 'effect'
import { platform, seeAttached, seeVisible, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Item 4 of the web reliability pass: after a reconnect, does a message another tab sent while this tab's socket was
 * down ever show? The transport resubscribes an open stream from the last cursor it received
 * (`packages/transport/src/client.ts`) and `messages.watch` answers every message after that cursor, so the gap must
 * close by itself. This drives it end to end: one tab whose socket the test cuts, and a post during the gap through the operation another tab's composer sends with.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 30_000 }))

/** The page's own socket, proxied so the test can cut it. */
interface Link {
  down: boolean
  client: WebSocketRoute | undefined
}

const link: Link = { down: false, client: undefined }

const routesSockets = (page: Page) =>
  Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      ws => {
        if (ws.protocols().includes('vite-hmr')) {
          ws.connectToServer()
          return
        }
        if (link.down) {
          void ws.close({ code: 1011, reason: 'the network is down' })
          return
        }
        link.client = ws
        const server = ws.connectToServer()
        ws.onMessage(message => server.send(message))
        server.onMessage(message => ws.send(message))
      },
    ),
  )

const sendFrom = (page: Page, text: string) =>
  Effect.promise(async () => {
    await page.locator('#message-draft').fill(text)
    await page.locator('#message-draft').press('Enter')
  })

const conversation = (page: Page) => page.getByRole('log', { name: 'Messages' })
/** The drawn bubble, not a collapsed turn rail's copy of the same words. */
const said = (page: Page, text: string) => conversation(page).getByText(text, { exact: true }).filter({ visible: true })
const seeText = (page: Page, text: string, timeout = 30_000) => Effect.promise(() => said(page, text).first().waitFor({ timeout }))

describe('a message sent while this tab was offline', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows after the reconnect, with no failure row and no replay of what was already drawn',
      () =>
        Effect.gen(function* () {
          const session = yield* openLiveSession(JSON.stringify([{ text: ['First reply'] }, { text: ['Second reply'] }]))
          const page = yield* session.open(desktop)
          yield* routesSockets(page)
          yield* Effect.promise(() => page.reload())
          yield* ready(page)
          yield* sendFrom(page, 'First message')
          yield* seeText(page, 'First reply')
          const thread = new URL(page.url()).searchParams.get('thread') ?? ''
          const meta = (name: string) => Effect.promise(async () => (await page.locator(`meta[name="${name}"]`).getAttribute('content')) ?? '')
          const [server, token] = [yield* meta('notrecode-server'), yield* meta('notrecode-token')]

          // This tab's socket drops; another one posts while it is down.
          link.down = true
          yield* Effect.promise(async () => link.client?.close({ code: 1011, reason: 'the network is down' }))
          yield* seeVisible(page, '#connection-notice[data-status="reconnecting"]', 15_000)
          yield* invokeOperation({ server, token, operation: 'messages.send', input: { thread, parts: [{ _tag: 'Text', text: 'Sent while offline' }] } })
          yield* invokeOperation({ server, token, operation: 'agent.run', input: { threadId: thread, wait: true } })

          link.down = false
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* seeText(page, 'Second reply', 25_000)
          // The message drawn before the drop stays exactly once, and nothing is drawn as a failure.
          assert.strictEqual(yield* Effect.promise(() => said(page, 'First reply').count()), 1)
          assert.strictEqual(
            yield* Effect.promise(() => page.getByText(/could not be read|was not saved/i).count()),
            0,
            'no read of the drop is drawn as a failure',
          )
          assert.deepStrictEqual(session.pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
