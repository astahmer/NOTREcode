import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { platform, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * A thread's live streams across tabs (plans/17 WB5), read on the wire. `agent.events` has no replay: a stream that
 * restarts loses the chunks sent in between, so the page keeps each thread's streams when another tab joins
 * (`StreamOptions.linger` in `packages/transport/src/client.ts`).
 *
 * Opening another tab neither cancels nor repeats the thread's own `agent.events` and `messages.watch` requests, and a
 * thread opened on a warm page has exactly one `agent.events` request, whoever reads it. Only the page's first thread
 * may have two: the context column's code loads after its first event, and a late reader opens its own.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }

const twoTurns = JSON.stringify([{ text: ['First ', 'answer.'] }, { text: ['Second ', 'answer.'] }])
/** Long enough for a loaded host's first cold answer (7 s measured); the bugs these tests catch never recover. */
const bound = 30_000
const shows = (page: Page, text: string) => Effect.promise(() => page.locator('#messages', { hasText: text }).waitFor({ timeout: bound }))
/** The thread the page shows, from its panel: its sidebar row may be drawn later than its answer. */
const shownThread = (page: Page) =>
  Effect.promise(async () => (await page.locator('[data-thread-panel]').filter({ visible: true }).first().getAttribute('data-thread-panel')) ?? '')
const send = (page: Page, text: string) =>
  Effect.promise(async () => {
    await page.locator('#message-draft').fill(text)
    await page.locator('#message-draft').press('Enter')
  })

/** Every request frame the page sends, as text, from the moment it is called (the page reloads to open a new socket). */
const recordFrames = (page: Page) =>
  Effect.promise(async () => {
    const sent: Array<string> = []
    page.on('websocket', socket => socket.on('framesent', frame => sent.push(typeof frame.payload === 'string' ? frame.payload : frame.payload.toString())))
    await page.reload()
    await page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: bound })
    return sent
  })

/**
 * The timeline's own `messages.watch` input. The header chips follow the newest message through another request, which
 * stops while they are hidden.
 */
const timeline = '"tail":80'

/** The ids of a thread's requests for `operation`, oldest first; `input` keeps the frames that hold that text. */
const requestsOf = (sent: ReadonlyArray<string>, operation: string, threadId: string, input = '') =>
  sent
    .filter(frame => frame.includes(`"operation":"${operation}"`) && frame.includes(threadId) && frame.includes(input))
    .map(frame => /"id":"([^"]+)"/u.exec(frame)?.[1] ?? '')

const cancelled = (sent: ReadonlyArray<string>, ids: ReadonlyArray<string>) =>
  ids.filter(id => sent.some(frame => frame.includes('"_tag":"Cancel"') && frame.includes(`"id":"${id}"`)))

describe('live streams across tabs', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "opening a thread tab keeps the other tab's agent.events and messages.watch subscriptions",
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(twoTurns)
          const page = yield* open(desktop)
          const sent = yield* recordFrames(page)
          yield* send(page, 'Warm the page')
          yield* shows(page, 'First answer.')
          const cold = yield* shownThread(page)
          yield* Effect.promise(() => page.locator('#sidebar-new-thread').click())
          yield* send(page, 'Hello')
          yield* shows(page, 'Second answer.')
          const threadId = yield* shownThread(page)
          assert.notStrictEqual(threadId, '')
          assert.notStrictEqual(threadId, cold, 'the second message opened its own thread')
          const events = requestsOf(sent, 'agent.events', threadId)
          const messages = requestsOf(sent, 'messages.watch', threadId, timeline)
          assert.strictEqual(events.length, 1, 'every reader of a thread on a warm page shares one agent.events request')
          assert.isAtLeast(messages.length, 1, 'the thread tab subscribed to messages.watch')

          // Another thread tab joins the collection; then the palette's tools.list is a later frame on the same socket.
          yield* Effect.promise(async () => {
            await page.locator('[data-wb-group]:has([data-thread-panel]) [data-wb-menu]').first().click()
            await page.locator('[data-wb-open-kind="thread"]').first().click()
            await page.locator('[data-wb-tab]').nth(1).waitFor()
            await page.keyboard.press('ControlOrMeta+K')
            await page.locator('#palette-input').fill('> runs list')
            // `>` lists the operations. An operation row exists only once tools.list answered: a request sent after the tab opened.
            await page.locator('#palette [data-value^="tool:"]').first().waitFor({ timeout: bound })
          })
          yield* paths.shoot(page, 'desktop-live-streams-01-two-tabs.png')
          assert.deepStrictEqual(cancelled(sent, events), [], 'the tab kept its agent.events stream')
          assert.deepStrictEqual(cancelled(sent, messages), [], 'the tab kept its messages.watch stream')
          assert.deepStrictEqual(requestsOf(sent, 'agent.events', threadId), events, 'agent.events was not requested again')
          assert.deepStrictEqual(requestsOf(sent, 'messages.watch', threadId, timeline), messages, 'messages.watch was not requested again')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      liveTimeout,
    )

    it.effect(
      'switching back to a thread within the kept-stream grace draws its messages again',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openLiveSession(twoTurns)
          const page = yield* open(desktop)

          yield* send(page, 'Alpha')
          yield* shows(page, 'First answer.')
          const first = yield* shownThread(page)
          assert.notStrictEqual(first, '')

          yield* Effect.promise(() => page.locator('#sidebar-new-thread').click())
          yield* send(page, 'Beta')
          yield* shows(page, 'Second answer.')
          const second = yield* shownThread(page)
          assert.notStrictEqual(second, '')
          assert.notStrictEqual(second, first, 'the second message opened its own thread')

          // Back within the 5 s grace: the kept `messages:<id>` queue already spent its snapshot.
          yield* Effect.promise(() => page.locator(`#select-${first}`).click())
          yield* shows(page, 'First answer.')
          yield* Effect.promise(() => page.locator(`#select-${second}`).click())
          yield* shows(page, 'Second answer.')
          yield* Effect.promise(() => page.locator(`#select-${first}`).click())
          yield* shows(page, 'First answer.')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      liveTimeout,
    )
  })
})
