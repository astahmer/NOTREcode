import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'
import { fill, openStatus, platform, press, seeGone, seeText, seeVisible, shootInto, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Subscriptions in a thread's ⋯: the menu entry thread-notify declares as data, and the two cards beside the thread that
 * list what it hears and who hears it, whose rows open that thread, mute, resume and stop one, at 1280 and 390 px.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/thread-notify/artifacts/subscription-cards/{desktop,phone}-0{1,2,3}-*.webp`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 860 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const Created = Schema.Struct({ id: Schema.String })
const Subscriptions = Schema.Struct({ watching: Schema.Array(Schema.Struct({ thread: Schema.String, muted: Schema.Boolean })) })

/** A click the palette covers fails with what the palette says: a refused command reopens it with its reason. */
const click = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .click()
      .catch(async (error: unknown) => {
        const said = (await page.locator('#palette').allInnerTexts()).join(' ')
        throw new Error(`${selector} took no click${said === '' ? '' : `; the palette covers the page: ${said}`}`, { cause: error })
      }),
  )

describe("web: Subscriptions in a thread's ⋯", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'is an entry of the ⋯, and the cards beside the thread list both sides, mute, resume and stop one, and open its thread',
      () =>
        Effect.gen(function* () {
          const { open, invoke, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Hi.'] }, { text: ['Hi again.'] }]))
          const path = yield* Path.Path
          const shoot = shootInto({
            directory: path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'thread-notify', 'artifacts', 'subscription-cards'),
          })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const heard = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: `Release notes (${viewport.name})` }))
            const hears = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: `Release lead (${viewport.name})` }))
            yield* fill(page, '#message-draft', `Lead thread on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Hi')

            const lead = new URL(page.url()).searchParams.get('thread') ?? ''
            yield* invoke('threads.subscribe', { threadId: heard.id, subscriberThreadId: lead })
            yield* invoke('threads.subscribe', { threadId: lead, subscriberThreadId: hears.id })

            yield* click(page, '#thread-menu')
            const entry = '[data-tab-menu-item="plugin:thread-notify/subscriptions"]'
            yield* seeVisible(page, entry, 15_000)
            assert.strictEqual((yield* Effect.promise(() => page.locator(entry).innerText())).trim(), 'Subscriptions')
            yield* shoot(page, `${viewport.name}-01-menu.png`)
            yield* click(page, entry)

            if (viewport.touch === true) {
              yield* openStatus(page, `[data-thread-panel="${lead}"]`)
              yield* click(page, `[data-thread-panel="${lead}"] [data-part="context-strip"] button`)
            }
            const place = viewport.touch === true ? '[data-part="context-sheet"] ' : ''
            const card = `${place}[data-context-card="thread-notify.subscriptions"]`
            const others = `${place}[data-context-card="thread-notify.subscribers"]`
            for (const [each, title, row] of [
              [card, 'Subscriptions', `Release notes (${viewport.name})`],
              [others, 'Subscribers', `Release lead (${viewport.name})`],
            ] as const) {
              yield* seeText(page, each, title)
              if ((yield* Effect.promise(() => page.locator(`${each} [aria-expanded="false"]`).count())) > 0)
                yield* click(page, `${each} [aria-expanded="false"]`)
              yield* seeText(page, each, row)
            }
            yield* shoot(page, `${viewport.name}-02-card.png`)

            const watching = Effect.map(invoke('threads.subscriptions', { thread: lead }), answer => Schema.decodeUnknownSync(Subscriptions)(answer).watching)
            yield* click(page, `${card} [data-context-row-action="mute"]`)
            yield* seeText(page, card, 'muted')
            yield* seeVisible(page, `${card} [data-context-row-action="resume"]`)
            assert.deepStrictEqual(yield* watching, [{ thread: heard.id, muted: true }])
            yield* shoot(page, `${viewport.name}-03-muted.png`)
            yield* click(page, `${card} [data-context-row-action="resume"]`)
            yield* seeVisible(page, `${card} [data-context-row-action="mute"]`)
            assert.deepStrictEqual(yield* watching, [{ thread: heard.id, muted: false }])

            // Muted elsewhere (an agent, a terminal): the card says so at once, well before the column's 30 s read.
            yield* invoke('threads.mute', { thread: hears.id, target: lead, muted: true })
            yield* seeVisible(page, `${others} [data-context-row-action="resume"]`, 8_000)

            yield* click(page, `${card} [data-context-row-action="unsubscribe"]`)
            // The column keeps its own copy under a phone's sheet: both leave once the thread hears nothing.
            yield* seeGone(page, '[data-context-card="thread-notify.subscriptions"] >> nth=0')
            assert.deepStrictEqual(yield* watching, [], 'Stop ended the subscription')

            yield* click(page, `${others} [data-context-row-open]`)
            yield* Effect.promise(() => page.waitForURL(url => url.searchParams.get('thread') === hears.id, { timeout: 15_000 }))
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
