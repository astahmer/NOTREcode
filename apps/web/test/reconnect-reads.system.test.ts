import { assert, describe, it } from '@effect/vitest'
import type { Page, WebSocketRoute } from '@playwright/test'
import { Effect, Fiber } from 'effect'
import { openSession, platform, seeAttached, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * Owner item 6: one dropped connection drew a wall of red, one row per island whose read was in flight ("the thread's
 * processes could not be read", the subagents, the reminders, the queue, "the layout was not saved"). A read the drop
 * cuts is not an error a view shows: the page says Reconnecting once, every view keeps its last good screen, and the
 * reads run again once the connection is back (`packages/transport/src/client.ts`, `repeatable`).
 *
 * Red-first: before the change the cut below left "could not be read" rows under the bar (4 at 1280 px, 1 at 390 px).
 * `NOTRECODE_SCREENSHOTS=1` refreshes `apps/web/artifacts/reconnect/*.png`; the `-before` shots are the old client's.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
/** The reads the thread's islands make as they draw: the ones that drew a failure row each. */
const islandReads = new Set(['processes.list', 'processes.count', 'delegation.activity', 'triggers.list', 'agent.queue.list', 'inbox.counts'])
const failureWords = /could not be read|Could not read|was not saved/u

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

/**
 * The page's own socket, proxied. `stalled`: the page's requests reach the server and its answers are held back, so the
 * reads the islands make are in flight when the test cuts the socket, as on a server that froze before it dropped.
 */
interface Link {
  down: boolean
  stalled: boolean
  client: WebSocketRoute | undefined
  /** Operations the page asked for, per socket it opened. */
  readonly sent: Array<Set<string>>
  /** Who waits for the page's next request. */
  readonly watchers: Set<(operation: string) => void>
}

const link: Link = { down: false, stalled: false, client: undefined, sent: [], watchers: new Set() }

/** The next operation the page asks for that `wanted` accepts. */
const nextSent = (wanted: (operation: string) => boolean) =>
  Effect.callback<string>(resume => {
    const watcher = (operation: string) => {
      if (!wanted(operation)) return
      link.watchers.delete(watcher)
      resume(Effect.succeed(operation))
    }
    link.watchers.add(watcher)
    return Effect.sync(() => link.watchers.delete(watcher))
  })

const operationOf = (message: string | Buffer) => {
  if (typeof message !== 'string') return undefined
  const match = /"_tag":"Invoke".*?"operation":"([^"]+)"/u.exec(message)
  return match?.[1]
}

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
        const sent = new Set<string>()
        link.sent.push(sent)
        link.client = ws
        const server = ws.connectToServer()
        ws.onMessage(message => {
          const operation = operationOf(message)
          server.send(message)
          if (operation === undefined) return
          sent.add(operation)
          for (const watcher of Array.from(link.watchers)) watcher(operation)
        })
        server.onMessage(message => {
          if (!link.stalled) ws.send(message)
        })
      },
    ),
  )

/** Two frames: the islands have drawn whatever the drop made of their reads. */
const drawn = (page: Page) => Effect.promise(() => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))))

/** The answers on screen: the turn rail's hidden hover card repeats the same words. */
const answers = (page: Page) => Effect.promise(() => page.getByText('Done.').filter({ visible: true }).count())

const failureRows = (page: Page) => Effect.promise(() => page.getByText(failureWords).count())

describe('reads across a dropped connection', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a drop draws the one Reconnecting bar over the last good screen, no island error rows, and the reads run again once back',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const page = yield* open(desktop)
          yield* routesSockets(page)
          yield* Effect.promise(() => page.reload())
          yield* ready(page)
          yield* Effect.promise(async () => {
            await page.locator('#message-draft').fill('Reconnect thread')
            await page.locator('#message-draft').press('Enter')
            await page.getByText('Done.').filter({ visible: true }).first().waitFor({ timeout: 30_000 })
          })
          const answered = yield* answers(page)
          yield* paths.shoot(page, 'reconnect/desktop-00-connected.png')

          for (const viewport of [{ ...desktop, name: 'phone', width: 390, height: 844 }, desktop]) {
            // The server stops answering, then the socket drops with the islands' reads in flight. A quiet thread reads
            // nothing on a timer: crossing the phone width draws the islands again, and each one reads.
            link.stalled = true
            const asked = yield* Effect.forkChild(nextSent(operation => islandReads.has(operation)).pipe(Effect.timeout('20 seconds')))
            yield* Effect.promise(() => page.setViewportSize({ width: viewport.width, height: viewport.height }))
            const inFlight = yield* Fiber.join(asked)
            link.down = true
            yield* Effect.promise(async () => link.client?.close({ code: 1011, reason: 'the network is down' }))
            link.stalled = false

            yield* seeVisible(page, '#connection-notice[data-status="reconnecting"]', 15_000)
            yield* drawn(page)
            assert.strictEqual(yield* Effect.promise(() => page.locator('#connection-notice').count()), 1, 'one bar for the whole page')
            yield* paths.shoot(page, `reconnect/${viewport.name}-01-reconnecting.png`)
            assert.strictEqual(yield* failureRows(page), 0, 'no island shows the dropped reads as its own failure')
            assert.strictEqual(yield* answers(page), answered, 'the last good screen stays')

            link.down = false
            // The transport's own backoff dials again (capped at 5 s): nothing is pressed.
            const askedAgain = yield* Effect.forkChild(nextSent(operation => operation === inFlight).pipe(Effect.timeout('20 seconds')))
            yield* seeAttached(page, '#connection[data-status="connected"]')
            // The read the drop cut runs again on the new socket.
            yield* Fiber.join(askedAgain)
            assert.strictEqual(yield* failureRows(page), 0, 'nothing failed once back')
            yield* paths.shoot(page, `reconnect/${viewport.name}-02-back.png`)
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      // One dev process and one Chromium page: a boot, a reload, and two drops the transport recovers from.
      90_000,
    )
  })
})
