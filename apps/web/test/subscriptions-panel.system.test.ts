import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { fill, openStatus, platform, press, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Subscriptions in a thread's ⋯: the menu entry thread-notify declares as data, and the card beside the thread that lists
 * what it hears, whose Stop ends one subscription, at 1280 and 390 px. `NOTRECODE_SCREENSHOTS=1` writes
 * `apps/web/artifacts/{desktop,phone}-subscriptions-0{1,2}-*.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 860 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const Created = Schema.Struct({ id: Schema.String })
const Subscriptions = Schema.Struct({ watching: Schema.Array(Schema.Struct({ thread: Schema.String })) })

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
      'is an entry of the ⋯, and the card beside the thread lists what it hears and stops one',
      () =>
        Effect.gen(function* () {
          const { open, invoke, paths, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Hi.'] }, { text: ['Hi again.'] }]))
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const heard = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title: `Release notes (${viewport.name})` }))
            yield* fill(page, '#message-draft', `Lead thread on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Hi')

            const lead = new URL(page.url()).searchParams.get('thread') ?? ''
            yield* invoke('threads.subscribe', { threadId: heard.id, subscriberThreadId: lead })

            yield* click(page, '#thread-menu')
            const entry = '[data-tab-menu-item="plugin:thread-notify/subscriptions"]'
            yield* seeVisible(page, entry, 15_000)
            assert.strictEqual((yield* Effect.promise(() => page.locator(entry).innerText())).trim(), 'Subscriptions')
            yield* paths.shoot(page, `${viewport.name}-subscriptions-01-menu.png`)
            yield* click(page, entry)

            if (viewport.touch === true) {
              yield* openStatus(page, `[data-thread-panel="${lead}"]`)
              yield* click(page, `[data-thread-panel="${lead}"] [data-part="context-strip"] button`)
            }
            const card = `${viewport.touch === true ? '[data-part="context-sheet"] ' : ''}[data-context-card="thread-notify.subscriptions"]`
            yield* seeText(page, card, 'Subscriptions')
            if ((yield* Effect.promise(() => page.locator(`${card} [aria-expanded="false"]`).count())) > 0)
              yield* click(page, `${card} [aria-expanded="false"]`)
            yield* seeText(page, card, `Release notes (${viewport.name})`)
            yield* paths.shoot(page, `${viewport.name}-subscriptions-02-card.png`)
            yield* click(page, `${card} [data-context-row-action="unsubscribe"]`)
            // The column keeps its own copy under a phone's sheet: both leave once the thread hears nothing.
            yield* seeGone(page, '[data-context-card="thread-notify.subscriptions"]')
            const left = Schema.decodeUnknownSync(Subscriptions)(yield* invoke('threads.subscriptions', { thread: lead }))
            assert.deepStrictEqual(left.watching, [], 'Stop ended the subscription')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
