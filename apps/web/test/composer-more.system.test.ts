import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { fill, platform, press, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * DSH's composer row (owner round 5, r5-img7/8): a ⋯ beside the model lists the thread's plugins' actions (Ask a side
 * question, plan mode, Saved prompts…, Rewind…) and the page's Reuse your last message; while a tool runs, its name and
 * clock sit beside the model, and while it only waits for an approval, nothing there counts.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

/** The menu is placed once the kit wrote its anchor's size on the positioner. */
const placed = () => {
  const popup = document.querySelector('[data-composer-more]')
  return popup instanceof HTMLElement && popup.parentElement !== null && popup.parentElement.style.getPropertyValue('--anchor-width') !== ''
}

describe("web: the composer's more actions and running tool", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'offers the plugins’ actions and Reuse, and shows no working clock while a call waits for approval',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openLiveSession(
            JSON.stringify([{ text: ['Hi.'] }, { text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] }]),
          )
          const page = yield* open(desktop)
          yield* fill(page, '#message-draft', 'First question')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Hi.')

          yield* Effect.promise(() => page.locator('#composer-more').click())
          yield* Effect.promise(() => page.waitForFunction(placed, undefined, { timeout: 10_000 }))
          // The plugins' entries are read when the menu opens (`ui.contributions`): wait for them, not for the frame.
          for (const entry of ['side-chat.btw', 'agent-loop.plan', 'page:reuse'])
            yield* Effect.promise(() => page.locator(`[data-more-entry="${entry}"]`).waitFor({ state: 'visible', timeout: 10_000 }))
          yield* paths.shoot(page, 'web-thread-ux/composer-more-desktop.png')
          yield* Effect.promise(() => page.locator('[data-more-entry="page:reuse"]').click())
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('#message-draft')?.value === 'First question', undefined, {
              timeout: 10_000,
            }),
          )

          // A tool call waits on its approval: the card is the one signal, so no clock beside the model, no Working row
          // and no "Working for" line count time nothing spends (dogfood 2026-12-04 #6).
          yield* fill(page, '#message-draft', 'Write a note')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#approval', 'Demo write')
          const working = page.locator('[data-running-tool], [data-part="live-work"] [data-part="working"], #thread-working')
          assert.strictEqual(yield* Effect.promise(() => working.count()), 0)
          yield* paths.shoot(page, 'dogfood-fixes/06-approval-one-signal-desktop.png')
          yield* Effect.promise(() => page.getByRole('button', { name: 'Allow once', exact: true }).click())
          yield* seeText(page, '#messages', 'Writing.')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
