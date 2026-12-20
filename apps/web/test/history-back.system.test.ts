import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { notreCli, openSession, openThreads, platform, type Viewport, waitStep } from '@notrecode/web-testing'

/**
 * Back draws the place it lands on (owner round 18 #1): the URL and the tab title moved from thread B to thread A, but
 * the panel's body stayed blank instead of drawing A's messages. Opening A, then B, then the browser's Back, Forward and
 * the sidebar's own Back button must each leave the address bar and the drawn conversation on the same thread, with no
 * reload in between. On a phone the thread list is a place of its own (the switcher's Threads tab), so a step from a
 * thread back to another thread crosses the list: two quick steps, which the page used to follow by writing the first
 * one's place over the entry the browser had already reached.
 */
const variants: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

interface Thread {
  readonly threadId: string
  readonly title: string
  readonly message: string
}

/** One address-bar parameter of the page as it stands. */
const param = (page: Page, name: string) => Effect.sync(() => new URL(page.url()).searchParams.get(name) ?? '')

/** The address bar names `thread`, and the panel the URL names draws its conversation and none of `other`'s. */
const showing = (page: Page, options: { readonly thread: Thread; readonly other: Thread; readonly step: string }) =>
  Effect.gen(function* () {
    // A history step is a same-document entry: read the address bar itself, not a navigation event.
    yield* Effect.promise(() => page.waitForFunction(threadId => new URL(location.href).searchParams.get('thread') === threadId, options.thread.threadId))
    assert.strictEqual(yield* param(page, 'thread'), options.thread.threadId, `${options.step}: the URL names the thread`)
    const body = `[data-wb-body="${yield* param(page, 'panel')}"]`
    yield* waitStep({
      page,
      step: `${options.step}: draws "${options.thread.message}"`,
      locator: page.locator(body, { hasText: options.thread.message }),
      timeout: 0,
    })
    assert.strictEqual(
      yield* Effect.promise(() => page.locator(body, { hasText: options.other.message }).count()),
      0,
      `${options.step}: the panel no longer draws the other thread`,
    )
  })

/** Opens a thread from its row in the list, as a person does. */
const openRow = (page: Page, viewport: Viewport, thread: Thread) =>
  Effect.gen(function* () {
    yield* openThreads(page, viewport)
    yield* Effect.promise(() => page.locator('#threads li[data-thread]', { hasText: thread.title }).first().click())
  })

const back = (page: Page) => Effect.promise(() => page.goBack())
const forward = (page: Page) => Effect.promise(() => page.goForward())

describe('Back and Forward redraw the place they land on', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'thread A, then B: Back draws A, Forward draws B, the sidebar Back draws A again',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors, home, paths } = yield* openSession(JSON.stringify([{ text: ['Done.'] }, { text: ['Done.'] }]))
          const threads: Array<Thread> = []
          for (const name of ['A', 'B']) {
            const title = `History thread ${name}`
            const created = yield* notreCli(home, ['threads', 'new', title])
            const threadId = created.split('\n')[0]?.trim() ?? ''
            // A thread nothing was sent in is a draft the list folds away; each message is its own, to tell them apart.
            const message = `Message for thread ${name}`
            yield* notreCli(home, ['threads', 'send', threadId, message])
            threads.push({ threadId, title, message })
          }
          const [a, b] = threads
          if (a === undefined || b === undefined) return yield* Effect.die(new Error('two threads were created'))

          for (const viewport of variants) {
            const phone = viewport.touch === true
            const page = yield* open(viewport)
            // Every step waits on what it reads (a row, the address bar, a drawn message), never on a clock: a loaded host
            // draws later, not differently, and the case's budget bounds the whole walk.
            page.setDefaultTimeout(0)
            yield* openRow(page, viewport, a)
            yield* showing(page, { thread: a, other: b, step: 'open A' })
            yield* openRow(page, viewport, b)
            yield* showing(page, { thread: b, other: a, step: 'open B' })

            if (phone) yield* back(page)
            yield* back(page)
            yield* showing(page, { thread: a, other: b, step: 'Back' })
            yield* paths.shoot(page, `history-back-${viewport.name}-01-back.png`)

            if (phone) yield* forward(page)
            yield* forward(page)
            yield* showing(page, { thread: b, other: a, step: 'Forward' })

            // The sidebar head's Back (DSH's): a wide screen's; a phone steps back with the browser's own.
            if (!phone) {
              yield* Effect.promise(() => page.locator('#history-back').click())
              yield* showing(page, { thread: a, other: b, step: 'the sidebar Back' })
              yield* paths.shoot(page, `history-back-${viewport.name}-02-sidebar-back.png`)
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process and one Chromium for two viewports, two CLI-created threads and their scripted turns.
      180_000,
    )
  })
})
