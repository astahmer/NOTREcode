import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page, WebSocketRoute } from '@playwright/test'
import { Effect } from 'effect'
import { listOption, liveTimeout, openRowMenu, openSession, platform, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * One long thread through what a real tab meets: it opens on its newest page, its socket drops while more than a page of
 * messages arrives, and it comes back with every message still reachable by scrolling up, each once. Then another
 * browser archives the thread and purges it while this one has it open: nothing of it is drawn again. The random-writer
 * checks (`plugins/members/test/sync-divergence.property.test.ts`) hold the same rules without a page. It scrolls with the
 * wheel, so it runs in a real browser.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }

/** More than the page a thread opens on (`timelinePage`, 80), so older messages stay on the server. */
const before = 130
/** More than a page again: what a tab that was away cannot be handed in one. */
const during = 100
const note = (index: number) => `note ${String(index).padStart(3, '0')}`

interface Link {
  down: boolean
  client: WebSocketRoute | undefined
}

/** The page's own socket, proxied so the test can cut it. */
const routesSockets = (page: Page, link: Link) =>
  Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      ws => {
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

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 30_000 }))
const conversation = (page: Page) => page.getByRole('log', { name: 'Messages' })
const seeNote = (page: Page, index: number) =>
  Effect.promise(() => conversation(page).getByText(note(index), { exact: true }).first().waitFor({ timeout: 30_000 }))

/** Scrolls up to the thread's first message, and answers every note drawn on the way with the most copies seen at once. */
const scrolledUp = (page: Page) =>
  Effect.promise(async () => {
    const seen = new Map<string, number>()
    const read = async () => {
      const words = (await conversation(page).innerText()).match(/note \d{3}/gu) ?? []
      for (const word of new Set(words)) seen.set(word, Math.max(seen.get(word) ?? 0, words.filter(other => other === word).length))
    }
    // The mouse alone: `hover` scrolls the list to the point it is given, which is the top of the whole thread.
    await page.mouse.move(700, 300)
    for (let turn = 0; turn < 200 && !seen.has(note(1)); turn++) {
      await read()
      // Less than a pane at a time, and on only once messages are in the pane again: every message on the way is drawn.
      await page.mouse.wheel(0, -400)
      // Two frames: the scroll is applied, then the rows it asked for are drawn.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      await page.waitForFunction(
        () => {
          const log = document.querySelector('[role="log"][aria-label="Messages"]')
          return [...(log?.querySelectorAll('*') ?? [])].some(node => {
            if (node.childElementCount > 0 || !/note \d{3}/u.test(node.textContent ?? '')) return false
            const { top, bottom } = node.getBoundingClientRect()
            return bottom > 0 && top < innerHeight
          })
        },
        undefined,
        { timeout: 15_000 },
      )
    }
    await read()

    return seen
  })

const rowOf = (page: Page, thread: string) => page.locator(`#threads [data-thread="${thread}"]`).first()
const pressMenu = (page: Page, thread: string, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* openRowMenu(page, rowOf(page, thread))
    for (const name of names) yield* Effect.promise(() => page.getByRole('menuitem', { name, exact: true }).click())
  })

describe('a long thread open in one browser', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps every message reachable after a drop, and draws nothing of the thread once another browser purged it',
      () =>
        Effect.gen(function* () {
          const session = yield* openSession(JSON.stringify([{ text: ['First reply'] }]))
          const { paths } = session
          const page = yield* session.open(desktop)
          const link: Link = { down: false, client: undefined }
          yield* routesSockets(page, link)
          yield* Effect.promise(() => page.reload())
          yield* ready(page)
          yield* Effect.promise(async () => {
            await page.locator('#message-draft').fill('A long thread')
            await page.locator('#message-draft').press('Enter')
          })
          yield* seeText(page, '#messages', 'First reply')
          const thread = new URL(page.url()).searchParams.get('thread') ?? ''
          const address = `${new URL(page.url()).origin}/?thread=${thread}`
          const meta = (name: string) => Effect.promise(async () => (await page.locator(`meta[name="${name}"]`).getAttribute('content')) ?? '')
          const [server, token] = [yield* meta('notrecode-server'), yield* meta('notrecode-token')]
          const say = (from: number, to: number) =>
            Effect.forEach(
              Array.from({ length: to - from + 1 }, (_, at) => from + at),
              index => invokeOperation({ server, token, operation: 'messages.send', input: { thread, parts: [{ _tag: 'Text', text: note(index) }] } }),
              { discard: true },
            )
          yield* say(1, before)

          // The thread opens on its newest page: the first messages are not in it.
          yield* Effect.promise(() => page.reload())
          yield* ready(page)
          yield* seeNote(page, before)
          yield* seeAttached(page, '#timeline-earlier')

          link.down = true
          yield* Effect.promise(async () => link.client?.close({ code: 1011, reason: 'the network is down' }))
          yield* seeVisible(page, '#connection-notice[data-status="reconnecting"]', 15_000)
          yield* paths.shoot(page, 'reconnect-older-01-down.png')
          yield* say(before + 1, before + during)
          link.down = false
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* seeNote(page, before + during)
          yield* paths.shoot(page, 'reconnect-older-02-back.png')

          const seen = yield* scrolledUp(page)
          yield* paths.shoot(page, 'reconnect-older-03-first.png')
          const wanted = Array.from({ length: before + during }, (_, at) => note(at + 1))
          assert.deepStrictEqual(
            wanted.filter(text => !seen.has(text)),
            [],
            'every message is reached by scrolling up',
          )
          assert.deepStrictEqual(
            [...seen].filter(([, copies]) => copies > 1),
            [],
            'and none is drawn twice',
          )

          // Another browser archives the thread, then purges it, while this one has it open.
          const other = yield* session.open(desktop)
          yield* ready(other)
          yield* pressMenu(other, thread, ['More', 'Archive'])
          yield* Effect.promise(() => rowOf(other, thread).waitFor({ state: 'detached', timeout: 15_000 }))
          yield* listOption(other, 'filter:archived')
          yield* Effect.promise(() => rowOf(other, thread).waitFor({ timeout: 15_000 }))
          // Archiving it there closes its tab here. The person opens it again from its address and reads on.
          yield* Effect.promise(() =>
            conversation(page)
              .getByText(/note \d{3}/u)
              .first()
              .waitFor({ state: 'detached', timeout: 15_000 }),
          )
          yield* Effect.promise(() => page.goto(address))
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* paths.shoot(page, 'reconnect-older-04-archived-elsewhere.png')
          // It opens where the person stopped reading, so any of its messages will do.
          yield* Effect.promise(() =>
            conversation(page)
              .getByText(/note \d{3}/u)
              .filter({ visible: true })
              .first()
              .waitFor({ timeout: 30_000 }),
          )
          yield* pressMenu(other, thread, ['Delete…'])
          yield* seeVisible(other, '#page-dialog')
          yield* Effect.promise(() => other.locator('#page-dialog-confirm').click())
          yield* Effect.promise(() => rowOf(other, thread).waitFor({ state: 'detached', timeout: 15_000 }))

          // The browser that had it open closes its tab, as it does for an archived thread: none of its words stay.
          yield* Effect.promise(() =>
            conversation(page)
              .getByText(/note \d{3}/u)
              .first()
              .waitFor({ state: 'detached', timeout: 15_000 }),
          )
          yield* paths.shoot(page, 'reconnect-older-05-purged-elsewhere.png')
          assert.notMatch(yield* Effect.promise(() => page.locator('body').innerText()), /note \d{3}/u, 'no message of it is left on the open page')

          // Opened again from its address, nothing the browser kept of it is drawn.
          yield* Effect.promise(() => page.goto(address))
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* ready(page)
          // The server's answer is on the page before the look: until then nothing could be drawn.
          yield* Effect.promise(() => page.getByText('Thread not found').first().waitFor({ state: 'visible', timeout: 15_000 }))
          yield* paths.shoot(page, 'reconnect-older-06-opened-again.png')
          assert.notMatch(yield* Effect.promise(() => page.locator('body').innerText()), /note \d{3}/u, 'no message of a purged thread is drawn')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="composer-card"]').count()), 0, 'nothing to type into')
          // The same page on a phone, for the picture only.
          const wide = page.viewportSize()
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          yield* seeVisible(page, '[data-thread-missing]')
          yield* paths.shoot(page, 'reconnect-older-07-not-found-phone.png')
          if (wide !== null) yield* Effect.promise(() => page.setViewportSize(wide))

          // The way on leads to the new-thread page, in the same tab.
          yield* Effect.promise(() => page.locator('[data-thread-missing]').getByRole('button', { name: 'New thread' }).click())
          yield* seeVisible(page, '#message-draft')
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
